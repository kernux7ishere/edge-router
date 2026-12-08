import { dispatchSearch } from "@/search/dispatcher";
import { fetchWithJinaReader } from "@/search/jina";
import { listAllAvailableModels } from "@/config/modelRegistry";
import { getAdminConfigShared, type AdminConfig } from "@/admin/store";
import { getProviderCredentials } from "@/routing/keyPool";
import {
  isModelAllowed,
  isPrincipalRestricted,
  type AuthPrincipal,
} from "@/admin/auth";
import { normalizeProviderId } from "@/config/providerAliases";
import type { EnvBindings } from "@/types/provider";

/**
 * Tools exposed by the EdgeRouter MCP Server
 */
export const MCP_TOOLS_LIST = [
  {
    name: "web_search",
    description: "Real-time web search via SearXNG, Tavily, Serper, Brave, or DuckDuckGo",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query" },
        limit: { type: "number", description: "Number of results (1-10)" },
      },
      required: ["query"],
    },
  },
  {
    name: "web_fetch",
    description: "Extracts and converts any web page into clean structured Markdown",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "URL of the page to extract" },
      },
      required: ["url"],
    },
  },
  {
    name: "list_providers",
    description:
      "Lists the providers and models the current key may use (a restricted key only sees its allowlist)",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
];

export interface McpToolOptions {
  /** Caller identity: a restricted key only lists what it may call. */
  principal?: AuthPrincipal | null;
  /** Pre-loaded config (the `/api/mcp/*` middleware already read it). */
  config?: AdminConfig | null;
}

const KEYLESS_PROVIDERS = new Set(["cloudflare-ai", "pollinations", "ollama", "jina-reader"]);

/**
 * The provider registry filtered exactly like `GET /v1/models`: only the
 * caller's allowlist, only enabled providers, and only providers that hold a
 * credential (or are keyless). `list_providers` used to dump the whole registry
 * to any valid key.
 */
async function listVisibleProviders(
  env: EnvBindings,
  cfg: AdminConfig,
  principal: AuthPrincipal | null | undefined,
): Promise<Record<string, unknown>> {
  const modelByProvider = new Map<string, { rawId: string; models: Array<Record<string, unknown>> }>();
  for (const model of listAllAvailableModels(cfg)) {
    if (principal && !isModelAllowed(principal, model.modelId, model.providerId)) continue;
    const id = normalizeProviderId(model.providerId);
    const entry = modelByProvider.get(id) || { rawId: model.providerId, models: [] };
    entry.models.push({
      id: model.modelId,
      owned_by: model.owned_by || model.providerId,
      context_length: model.context_length,
      capabilities: model.capabilities,
    });
    modelByProvider.set(id, entry);
  }

  // Custom providers with an empty catalog are still callable (free-text model
  // ids), so a key that may use them sees them without models.
  for (const id of Object.keys(cfg.customProviders || {})) {
    const norm = normalizeProviderId(id);
    if (modelByProvider.has(norm)) continue;
    if (principal && isPrincipalRestricted(principal) && !isModelAllowed(principal, `${norm}/*`, norm)) continue;
    modelByProvider.set(norm, { rawId: norm, models: [] });
  }

  const out: Record<string, unknown> = {};
  for (const [id, entry] of modelByProvider) {
    const custom = cfg.customProviders?.[entry.rawId] || cfg.customProviders?.[id];
    const restricted = principal ? isPrincipalRestricted(principal) : false;
    if (principal && restricted && !isModelAllowed(principal, `${id}/*`, id) && entry.models.length === 0) {
      continue;
    }
    if (cfg.providerStates?.[id]?.enabled === false) continue;
    if (!KEYLESS_PROVIDERS.has(id)) {
      const creds = await getProviderCredentials(env, id).catch(() => []);
      const stored = custom ? (custom.apiKeys || []).some(Boolean) : false;
      if (creds.length === 0 && !stored) continue;
    }
    out[id] = {
      id,
      name: custom?.name || id,
      baseUrl: cfg.providerBaseUrls?.[id] || custom?.baseUrl,
      protocol: custom?.protocol || "openai",
      models: entry.models,
    };
  }
  return out;
}

export async function executeMcpTool(
  name: string,
  args: Record<string, any>,
  env: EnvBindings,
  options: McpToolOptions = {},
): Promise<any> {
  switch (name) {
    case "web_search": {
      const searchRes = await dispatchSearch({ query: args.query, limit: args.limit || 5 }, env);
      // P1-S15: an all-provider outage must not look like "no results".
      if (searchRes.all_failed) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: searchRes.error, errors: searchRes.errors }, null, 2) }],
          isError: true,
        };
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(searchRes.results, null, 2),
          },
        ],
      };
    }

    case "web_fetch": {
      const page = await fetchWithJinaReader(args.url);
      return {
        content: [
          {
            type: "text",
            text: page.content,
          },
        ],
      };
    }

    case "list_providers": {
      const cfg = options.config ?? (await getAdminConfigShared(env));
      const providers = await listVisibleProviders(env, cfg, options.principal);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(providers, null, 2),
          },
        ],
      };
    }

    default:
      throw new Error(`Unknown MCP tool: ${name}`);
  }
}

/** How often an idle SSE stream emits a comment frame (keeps proxies awake). */
export const MCP_SSE_HEARTBEAT_MS = 15_000;

/** Per-client stream registry (`GET /api/mcp/sse` → `POST /api/mcp/messages`). */
interface McpSession {
  id: string;
  controller: ReadableStreamDefaultController<Uint8Array>;
  timer?: ReturnType<typeof setInterval>;
  closed: boolean;
}

const mcpSessions = new Map<string, McpSession>();

function sseFrame(event: string | null, data: string): Uint8Array {
  return new TextEncoder().encode(`${event ? `event: ${event}\n` : ""}data: ${data}\n\n`);
}

export function mcpSessionIdFrom(header: string | null | undefined): string | null {
  const value = (header || "").trim();
  return mcpSessions.has(value) ? value : null;
}

/** Writes one JSON-RPC message to the session's SSE stream (false if gone). */
export function sendMcpSessionMessage(sessionId: string | null | undefined, message: unknown): boolean {
  if (!sessionId) return false;
  const session = mcpSessions.get(sessionId);
  if (!session || session.closed) return false;
  try {
    session.controller.enqueue(sseFrame("message", JSON.stringify(message)));
    return true;
  } catch {
    closeMcpSession(sessionId);
    return false;
  }
}

/** Ends a session: heartbeat stopped, stream closed, id forgotten. */
export function closeMcpSession(sessionId: string | null | undefined): void {
  if (!sessionId) return;
  const session = mcpSessions.get(sessionId);
  if (!session) return;
  session.closed = true;
  if (session.timer) clearInterval(session.timer);
  mcpSessions.delete(sessionId);
  try {
    session.controller.close();
  } catch {
    // already closed by the client / error path
  }
}

/** Test helper: close every open MCP stream. */
export function closeAllMcpSessions(): void {
  for (const id of Array.from(mcpSessions.keys())) closeMcpSession(id);
}

/**
 * MCP SSE transport: `GET /api/mcp/sse`.
 *
 * Every client gets its own session id and stream; the `endpoint` event tells
 * the client where to POST (`?sessionId=`), the server sends a heartbeat
 * comment every `MCP_SSE_HEARTBEAT_MS` so idle proxies do not drop it, and the
 * stream is closed cleanly when the client disconnects (`cancel`), on error,
 * or when the runtime aborts the request.
 */
export function handleMcpSse(_env: EnvBindings, signal?: AbortSignal): Response {
  const sessionId = crypto.randomUUID();
  let session: McpSession;
  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      session = { id: sessionId, controller, closed: false };
      mcpSessions.set(sessionId, session);
      controller.enqueue(sseFrame("endpoint", `/api/mcp/messages?sessionId=${sessionId}`));
      controller.enqueue(
        sseFrame(
          "message",
          JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed", params: {} }),
        ),
      );
      session.timer = setInterval(() => {
        if (session.closed) return;
        try {
          controller.enqueue(new TextEncoder().encode(`: heartbeat ${Date.now()}\n\n`));
        } catch {
          closeMcpSession(sessionId);
        }
      }, MCP_SSE_HEARTBEAT_MS);
    },
    cancel() {
      closeMcpSession(sessionId);
    },
  });
  signal?.addEventListener("abort", () => closeMcpSession(sessionId));
  return new Response(readable, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      "X-MCP-Session-Id": sessionId,
    },
  });
}
