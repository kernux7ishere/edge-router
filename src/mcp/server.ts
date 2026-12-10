// EdgeRouter Model Context Protocol (MCP) tool registry and SSE session transport.

import { dispatchSearch } from "@/search/dispatcher";
import { fetchWithJinaReader } from "@/search/jina";
import { listAllAvailableModels } from "@/config/modelRegistry";
import { getAdminConfigShared, type AdminConfig } from "@/admin/store";
import { getProviderCredentials } from "@/routing/keyPool";
import { isModelAllowed, isPrincipalRestricted, type AuthPrincipal } from "@/admin/auth";
import { normalizeProviderId } from "@/config/providerAliases";
import { SHARED_TEXT_ENCODER, SSE_RESPONSE_HEADERS } from "@/adapters/sseStream";
import type { EnvBindings } from "@/types/provider";

export const MCP_SSE_HEARTBEAT_MS = 15_000;

export const MCP_TOOLS_LIST = [
  {
    name: "web_search",
    description: "Real-time web search across configured search engines (Tavily, Serper, Firecrawl, Exa)",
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

export type McpToolOptions = {
  principal?: AuthPrincipal | null;
  config?: AdminConfig | null;
};

type McpToolResult = {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
};

type McpToolHandler = (
  args: Record<string, any>,
  env: EnvBindings,
  options: McpToolOptions,
) => Promise<McpToolResult>;

const KEYLESS_PROVIDERS = new Set(["cloudflare-ai", "pollinations", "ollama", "jina-reader"]);

async function collectVisibleProviders(
  env: EnvBindings,
  cfg: AdminConfig,
  principal: AuthPrincipal | null | undefined,
): Promise<Record<string, unknown>> {
  const grouped = new Map<string, { rawId: string; models: Array<Record<string, unknown>> }>();
  for (const model of listAllAvailableModels(cfg)) {
    if (principal && !isModelAllowed(principal, model.modelId, model.providerId)) continue;
    const id = normalizeProviderId(model.providerId);
    let entry = grouped.get(id);
    if (!entry) {
      entry = { rawId: model.providerId, models: [] };
      grouped.set(id, entry);
    }
    entry.models.push({
      id: model.modelId,
      owned_by: model.owned_by || model.providerId,
      context_length: model.context_length,
      capabilities: model.capabilities,
    });
  }

  const restricted = Boolean(principal && isPrincipalRestricted(principal));
  for (const id of Object.keys(cfg.customProviders || {})) {
    const norm = normalizeProviderId(id);
    if (grouped.has(norm)) continue;
    if (restricted && principal && !isModelAllowed(principal, `${norm}/*`, norm)) continue;
    grouped.set(norm, { rawId: norm, models: [] });
  }

  // Evaluate credential availability in parallel rather than serially across providers.
  const candidates = Array.from(grouped.entries()).filter(([id, entry]) => {
    if (cfg.providerStates?.[id]?.enabled === false) return false;
    if (restricted && principal && !isModelAllowed(principal, `${id}/*`, id) && entry.models.length === 0) {
      return false;
    }
    return true;
  });

  const resolved = await Promise.all(
    candidates.map(async ([id, entry]) => {
      const custom = cfg.customProviders?.[entry.rawId] || cfg.customProviders?.[id];
      if (!KEYLESS_PROVIDERS.has(id)) {
        const creds = await getProviderCredentials(env, id).catch(() => []);
        const hasInline = Boolean(custom?.apiKeys?.some(Boolean));
        if (creds.length === 0 && !hasInline) return null;
      }
      return [
        id,
        {
          id,
          name: custom?.name || id,
          baseUrl: cfg.providerBaseUrls?.[id] || custom?.baseUrl,
          protocol: custom?.protocol || "openai",
          models: entry.models,
        },
      ] as const;
    }),
  );

  const visible: Record<string, unknown> = {};
  for (const row of resolved) {
    if (row) visible[row[0]] = row[1];
  }
  return visible;
}

const TOOL_HANDLERS: Readonly<Record<string, McpToolHandler>> = {
  async web_search(args, env) {
    const res = await dispatchSearch({ query: args.query, limit: args.limit || 5 }, env);
    if (res.all_failed) {
      return {
        content: [{ type: "text", text: JSON.stringify({ error: res.error, errors: res.errors }, null, 2) }],
        isError: true,
      };
    }
    return { content: [{ type: "text", text: JSON.stringify(res.results, null, 2) }] };
  },
  async web_fetch(args) {
    const page = await fetchWithJinaReader(args.url);
    return { content: [{ type: "text", text: page.content }] };
  },
  async list_providers(_args, env, options) {
    const cfg = options.config ?? (await getAdminConfigShared(env));
    const providers = await collectVisibleProviders(env, cfg, options.principal);
    return { content: [{ type: "text", text: JSON.stringify(providers, null, 2) }] };
  },
};

export async function executeMcpTool(
  name: string,
  args: Record<string, any>,
  env: EnvBindings,
  options: McpToolOptions = {},
): Promise<any> {
  const handler = Object.prototype.hasOwnProperty.call(TOOL_HANDLERS, name)
    ? TOOL_HANDLERS[name]
    : undefined;
  if (!handler) throw new Error(`Unknown MCP tool: ${name}`);
  return handler(args, env, options);
}

type McpStreamSession = {
  id: string;
  controller: ReadableStreamDefaultController<Uint8Array>;
  heartbeat?: ReturnType<typeof setInterval>;
  closed: boolean;
};

const activeSessions = new Map<string, McpStreamSession>();

function encodeMcpFrame(event: string | null, data: string): Uint8Array {
  return SHARED_TEXT_ENCODER.encode(`${event ? `event: ${event}\n` : ""}data: ${data}\n\n`);
}

export function mcpSessionIdFrom(header: string | null | undefined): string | null {
  const id = (header || "").trim();
  return activeSessions.has(id) ? id : null;
}

export function sendMcpSessionMessage(
  sessionId: string | null | undefined,
  message: unknown,
): boolean {
  if (!sessionId) return false;
  const session = activeSessions.get(sessionId);
  if (!session || session.closed) return false;

  try {
    session.controller.enqueue(encodeMcpFrame("message", JSON.stringify(message)));
    return true;
  } catch {
    closeMcpSession(sessionId);
    return false;
  }
}

export function closeMcpSession(sessionId: string | null | undefined): void {
  if (!sessionId) return;
  const session = activeSessions.get(sessionId);
  if (!session) return;

  session.closed = true;
  if (session.heartbeat) clearInterval(session.heartbeat);
  activeSessions.delete(sessionId);
  try {
    session.controller.close();
  } catch {
    // Stream may already be closed by peer disconnect
  }
}

export function closeAllMcpSessions(): void {
  for (const id of Array.from(activeSessions.keys())) closeMcpSession(id);
}

export function handleMcpSse(_env: EnvBindings, signal?: AbortSignal): Response {
  const sessionId = crypto.randomUUID();
  let session: McpStreamSession;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      session = { id: sessionId, controller, closed: false };
      activeSessions.set(sessionId, session);

      controller.enqueue(encodeMcpFrame("endpoint", `/api/mcp/messages?sessionId=${sessionId}`));
      controller.enqueue(
        encodeMcpFrame(
          "message",
          JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed", params: {} }),
        ),
      );

      session.heartbeat = setInterval(() => {
        if (session.closed) return;
        try {
          controller.enqueue(SHARED_TEXT_ENCODER.encode(`: heartbeat ${Date.now()}\n\n`));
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

  return new Response(stream, {
    headers: {
      ...SSE_RESPONSE_HEADERS,
      "X-Accel-Buffering": "no",
      "X-MCP-Session-Id": sessionId,
    },
  });
}
