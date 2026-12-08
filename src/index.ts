import { Hono } from "hono";
import { cors } from "hono/cors";
import { listAllAvailableModels } from "./config/modelRegistry";
import {
  formatAnthropicToOpenAI,
  formatOpenAIToAnthropic,
  createOpenAIToAnthropicTransformStream,
} from "./adapters/anthropic";
import {
  startProviderOAuth,
  exchangeProviderOAuth,
  pollProviderOAuth,
} from "./oauth/providers";
import { applyContextCompression } from "./compression/pipeline";
import { applyModalityBridge } from "./modality/bridge";
import { dispatchWithCascade, isRequestModelAllowed } from "./routing/cascade";
import { getProviderCredentials } from "./routing/keyPool";
import { normalizeProviderId } from "./config/providerAliases";
import { envHasUsableCredential, KEYLESS_PROVIDERS as KEYLESS_PROVIDER_IDS } from "./routing/credentialHealth";

import { registerCustomProvider } from "./config/providers";
import { ownEntries } from "./adapters/openai-compatible";
import {
  augmentRequestWithWebSearch,
  dispatchSearch,
  invalidSearchProvider,
  searchResponseStatus,
} from "./search/dispatcher";
import { dispatchFetchCascade, FETCH_CASCADE_ORDER, resolveFetchProviders } from "./search/fetchCascade";
import { handleGenerateImages, handleEditImages } from "./adapters/images";
import { handleAudioSpeech, handleAudioTranscriptions, handleAudioTranslations } from "./adapters/audio";
import {
  discoverCompanionProject,
  exchangeAntigravityCode,
  fetchGoogleUserEmail,
  getAntigravityAuthUrl,
  refreshAntigravityToken,
  upsertAntigravityAccount,
} from "./oauth/antigravity";
import { resolveAntigravityEgress } from "./config/antigravityEgress";
import { executeMcpTool, handleMcpSse, MCP_TOOLS_LIST } from "./mcp/server";
import { adminRouter } from "./admin/routes";
import { getSearchProviderDefinition } from "./config/searchProviders";
import { guardApiRequest, handleRoutedRequest } from "./models/readPath";
import {
  buildModelsBody,
  buildModelsBodyForKinds,
  filterCompiledModelsForPrincipal,
  parseListKinds,
} from "./models/routeCache";
import { readSynced } from "./models/compile";
import {
  DECISION_MODEL,
  decisionBindingInput,
  decisionInputTokens,
  validateDecisionRequest,
} from "./decisions/decide";
import { recordUsage } from "./routing/costTracker";
import { fromBase64, getStoredProviderIcon } from "./admin/providerIcons";
import { APP_VERSION, APP_COMMIT_SHA, APP_BUILD_TIME } from "./config/version";
import { BUILD_COMMIT_FULL } from "./config/buildInfo";
import {
  extractBearer,
  resolvePrincipal,
  unauthorized,
  forbidden,
  isModelAllowed,
  isPrincipalRestricted,
} from "./admin/auth";
import {
  getAdminConfig,
  getAdminConfigShared,
  getAntigravityOAuthCredentials,
} from "./admin/store";
import { hasGatewayFields, rawBodyMayNeedLiteCompression } from "./routing/rawBody";
import { prepareChatRequestBody } from "./routing/largeBody";
import { tryLargeBodyFastPath } from "./routing/largeFastPath";
import type { AnthropicMessagesRequest } from "./types/anthropic";
import type { ChatCompletionRequest } from "./types/openai";
import type { EnvBindings } from "./types/provider";
import type { SearchRequest } from "./types/search";

type Variables = {
  principal: import("./admin/auth").AuthPrincipal;
  adminConfig: import("./admin/store").AdminConfig;
  /** Provider order resolved from a compiled route (chat path). */
  routePlan: import("./routing/cascade").RouteDispatchPlan;
};
const app = new Hono<{ Bindings: EnvBindings; Variables: Variables }>();

const KEYLESS_PROVIDERS = KEYLESS_PROVIDER_IDS;

function safeExecutionCtx(c: any): ExecutionContext | undefined {
  try {
    return c.executionCtx as ExecutionContext;
  } catch {
    return undefined;
  }
}

/**
 * Provider ids that can actually serve a request right now: enabled, and either
 * keyless or holding at least one credential (stored + enabled, or env).
 *
 * Uses ONE batched KV read of `credentials_<id>` (plus a second one for the
 * legacy `keys_` fallback of ids that had no `credentials_` value), then the
 * `getProviderCredentials` cache otherwise, instead of 2 reads × N.
 */
async function resolveUsableProviders(
  env: EnvBindings,
  providerStates: Record<string, { enabled: boolean }> | undefined,
  providerIds: string[],
): Promise<Set<string>> {
  const usable = new Set<string>();
  const candidates: string[] = [];
  for (const providerId of providerIds) {
    if (providerStates?.[providerId]?.enabled === false) continue;
    if (KEYLESS_PROVIDERS.has(providerId)) {
      usable.add(providerId);
      continue;
    }
    candidates.push(providerId);
  }
  const kv = env.OMNI_KEYS as unknown as
    | { get(keys: string[], type?: "text"): Promise<Map<string, string | null>> }
    | undefined;
  if (!kv || candidates.length === 0) {
    for (const providerId of candidates) {
      const credentials = await getProviderCredentials(env, providerId).catch(() => []);
      if (credentials.length > 0) usable.add(providerId);
    }
    return usable;
  }

  const stored = new Map<string, string | null>();
  try {
    const read = async (keys: string[]) => {
      if (keys.length === 0) return new Map<string, string | null>();
      return kv.get(keys, "text");
    };
    const first = await read(candidates.map((id) => `credentials_${normalizeProviderId(id)}`));
    for (const id of candidates) {
      const value = first.get(`credentials_${normalizeProviderId(id)}`) ?? first.get(`credentials_${id}`);
      if (value) stored.set(id, value);
    }
    // Legacy `keys_` fallback only for ids without a `credentials_` value.
    const missing = candidates.filter((id) => !stored.has(id));
    const legacy = await read(missing.map((id) => `keys_${normalizeProviderId(id)}`));
    for (const id of missing) {
      const value = legacy.get(`keys_${normalizeProviderId(id)}`) ?? legacy.get(`keys_${id}`);
      if (value) stored.set(id, value);
    }
  } catch {
    // Batch read failed: same answer via the per-provider cached path below.
  }

  for (const providerId of candidates) {
    // Cached credentials (stored + env) answer first; the 30 s TTL means a
    // provider already resolved in this isolate costs no KV read.
    const credentials = await getProviderCredentials(env, providerId).catch(() => []);
    if (credentials.length > 0) {
      usable.add(providerId);
      continue;
    }
    // getProviderCredentials also includes environment keys, so an env key
    // counts as usable even when every stored credential is disabled.
    if (envHasUsableCredential(providerId, credentialEntriesFromKv(stored.get(providerId)), false)) {
      usable.add(providerId);
    }
  }
  return usable;
}

/** Parses a batched KV credential value into `{ enabled }` entries. */
function credentialEntriesFromKv(raw: string | null | undefined): Array<{ enabled?: boolean }> {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter(
        (item): item is { enabled?: boolean } => Boolean(item) && typeof item === "object",
      );
    }
  } catch {
    // Not the JSON format: the legacy value is a comma-separated key list.
    return raw.split(",").map((apiKey) => ({ apiKey, enabled: true })).filter((e) => "apiKey" in e);
  }
  return [];
}

// Restrict admin CORS to same-origin
app.use("/api/admin/*", async (c, next) => {
  const origin = c.req.header("Origin") || "";
  const host = c.req.header("Host") || "";
  const allowed = !origin || origin.includes(host) || origin === "null";
  if (c.req.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": allowed ? origin || "*" : "",
        "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Authorization, Content-Type",
        "Access-Control-Max-Age": "86400",
      },
    });
  }
  await next();
  if (allowed && origin) {
    c.header("Access-Control-Allow-Origin", origin);
  }
});

// CORS — required for browser clients and IDEs. `/api/admin/*` keeps its own
// host-limited policy (src/admin/cors.ts): a blanket `*` here would overwrite it.
const clientCors = cors({
  origin: "*",
  allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowHeaders: ["*"],
  exposeHeaders: ["*"],
});
app.use("*", async (c, next) => {
  if (c.req.path.startsWith("/api/admin/")) return next();
  return clientCors(c, next);
});

// AUTH MIDDLEWARE — /v1/* routes (fail-closed)
app.use("/v1/*", async (c, next) => {
  const token = extractBearer(c);
  // Fetch the config once and share it with the handler via context, so the
  // same request does not clone the config several times.
  const cfg = await getAdminConfigShared(c.env);
  const principal = await resolvePrincipal(c, token, cfg);
  if (!principal) return unauthorized();
  c.set("principal", principal);
  c.set("adminConfig", cfg);
  return next();
});

// Compiled-route read path (models with a `model:route:*` entry). It returns
// null for every request it does not own, and those fall through to the legacy
// handlers below unchanged.
app.use("/v1/*", async (c, next) => {
  const routed = await handleRoutedRequest(c as any);
  if (routed) return routed;
  return next();
});

// AUTH MIDDLEWARE — /api/oauth/* (admin-only, except browser redirect callback)
app.use("/api/oauth/*", async (c, next) => {
  if (c.req.path === "/api/oauth/antigravity/callback") return next();
  const principal = await resolvePrincipal(c, extractBearer(c));
  if (!principal || principal.kind !== "master") return unauthorized();
  return next();
});

// AUTH MIDDLEWARE — /api/mcp/*
app.use("/api/mcp/*", async (c, next) => {
  const cfg = await getAdminConfigShared(c.env);
  const mcpEnabled = cfg.gatewaySettings?.enableMcpServer ?? c.env.ENABLE_MCP_SERVER === "true";
  if (!mcpEnabled) {
    return c.json(
      { error: { message: "MCP server is disabled. Enable it in Settings or set ENABLE_MCP_SERVER=true." } },
      404
    );
  }
  const principal = await resolvePrincipal(c, extractBearer(c));
  if (!principal) return unauthorized();
  return next();
});

// VS Code token alias: /api/v1/vscode/:token/* -> /v1/...
app.all("/api/v1/vscode/:token/*", async (c) => {
  const path = c.req.path.replace(/^\/api\/v1\/vscode\/[^/]+/, "/v1");
  const url = new URL(c.req.url);
  url.pathname = path;
  const newReq = new Request(url.toString(), c.req.raw);
  return app.fetch(newReq, c.env, safeExecutionCtx(c) as any);
});

// Version headers on API responses
app.use("*", async (c, next) => {
  await next();
  c.header("X-EdgeRouter-Version", APP_VERSION);
  c.header("X-EdgeRouter-Commit", APP_COMMIT_SHA);
});

// Health check (public)
app.get("/health", (c) =>
  c.json({
    status: "ok",
    engine: "edge-router",
    version: APP_VERSION,
    commit: APP_COMMIT_SHA,
    architecture: "Cloudflare Workers Serverless",
    commitFull: BUILD_COMMIT_FULL,
    builtAt: APP_BUILD_TIME,
    timestamp: new Date().toISOString(),
  })
);

// GET /v1/models
app.get("/v1/models", async (c) => {
  // Compiled routes own the list when the store has it (single KV read, cached
  // 60 s per isolate); otherwise the legacy catalog below is used.
  const kv = c.env.OMNI_KEYS as unknown as import("./models/dict").DictKv | undefined;
  const kinds = parseListKinds(c.req.query("kind"));
  if (kv && kinds) {
    let ctxWaiter: { waitUntil(p: Promise<unknown>): void } | undefined;
    try {
      ctxWaiter = c.executionCtx;
    } catch {
      ctxWaiter = undefined;
    }
    // Compiled lists are authoritative only after a built-in Sync (`model:synced`).
    const synced = await readSynced(kv);
    const raw = synced ? await kv.get(`model:list:${kinds[0]}`) : null;
    if (raw !== null) {
      let body = await buildModelsBodyForKinds(kv, kinds, ctxWaiter);
      const viewer = c.get("principal") as import("./admin/auth").AuthPrincipal | null | undefined;
      // Only a restricted virtual key sees a filtered list: the master token is
      // unrestricted (the legacy branch below lists every configured model).
      // CORS on the JSON list response (the compiled branch was missing it while
      // legacy `c.json` got it from the global middleware; the global one will
      // skip `/v1/models` too, so both branches set it here).
      if (viewer && isPrincipalRestricted(viewer)) {
        // P1-R1: the compiled lists are key-independent. A restricted key must
        // not see models/providers outside its allowlist, and combos it may use
        // were missing from the list entirely.
        const cfgForLists = c.get("adminConfig") ?? (await getAdminConfigShared(c.env));
        const providerIds = Array.from(
          new Set(listAllAvailableModels(cfgForLists).map((m) => m.providerId)),
        );
        const usable = await resolveUsableProviders(c.env, cfgForLists.providerStates, providerIds);
        body = filterCompiledModelsForPrincipal(body, {
          restricted: isPrincipalRestricted(viewer),
          allow: (provider, upstream) =>
            usable.has(provider) && isModelAllowed(viewer, `${provider}/${upstream}`, provider),
          allowCombo: (id) => isModelAllowed(viewer, id),
          combos: Object.values(cfgForLists.combos || {})
            .filter((combo) => combo.enabled)
            .map((combo) => ({ id: combo.id, description: combo.description })),
        });
      }
      return new Response(body, {
        headers: {
          "Content-Type": "application/json",
          "X-EdgeRouter-Models": "routes",
          "Access-Control-Allow-Origin": "*",
        },
      });
    }
    // A missing compiled list (even when `synced`) must not hide legacy models:
    // fall through to the catalog below, which filters by kind and principal.
  }

  const adminCfg = c.get("adminConfig") ?? (await getAdminConfigShared(c.env));
  const principal = c.get("principal") as import("./admin/auth").AuthPrincipal | null | undefined;

  const comboModels = Object.values(adminCfg.combos)
    .filter((cb) => cb.enabled)
    .filter((cb) => !principal || isModelAllowed(principal, cb.id))
    .map((cb) => ({
      id: cb.id,
      object: "model",
      created: 1710000000,
      owned_by: "edgerouter-combos",
      description: cb.description,
    }));

  // Unrestricted clients should only see models they can actually call.
  // Providers without a stored or environment credential are not configured,
  // so their catalog entries must not leak into the global model list. A
  // provider whose credentials are all disabled is just as unusable and is
  // excluded too (it is restored as soon as one credential is re-enabled).
  //
  // The check runs before the per-key filter: a restricted key should still see
  // the models it is allowed to use, and only the routability is global.
  const providerIds = Array.from(new Set(listAllAvailableModels(adminCfg).map((m) => m.providerId)));
  const usable = await resolveUsableProviders(c.env, adminCfg.providerStates, providerIds);
  const visibleModels = listAllAvailableModels(adminCfg)
    .filter((m) => !principal || isModelAllowed(principal, m.modelId, m.providerId))
    .filter((m) => usable.has(m.providerId));

  // Built-in entries carry the bare model id; custom providers carry the
  // canonical `provider/model` id, so their prefix is never dropped.
  const isCanonical = (providerId: string, modelId: string): boolean =>
    modelId.startsWith(`${providerId}/`);
  const modelIdWithoutProvider = (providerId: string, modelId: string): string =>
    isCanonical(providerId, modelId) ? modelId.slice(providerId.length + 1) : modelId;

  // A bare model id served by several providers is ambiguous: a client cannot
  // know which provider it will reach. Expose those as `provider/model` so the
  // id round-trips unambiguously (resolveCandidates honours the prefix).
  const idCounts = new Map<string, number>();
  for (const m of visibleModels) {
    const key = modelIdWithoutProvider(m.providerId, m.modelId).toLowerCase();
    idCounts.set(key, (idCounts.get(key) || 0) + 1);
  }

  const modelData = visibleModels.map((m) => {
    const bare = modelIdWithoutProvider(m.providerId, m.modelId);
    const ambiguous = (idCounts.get(bare.toLowerCase()) || 0) > 1;
    const publicId =
      isCanonical(m.providerId, m.modelId) || ambiguous ? `${m.providerId}/${bare}` : bare;
    return {
      id: publicId,
      object: "model",
      created: 1710000000,
      owned_by: m.owned_by || m.providerId,
      permission: [],
      root: publicId,
      parent: null,
      pricing: m.pricing,
      context_length: m.context_length,
      capabilities: m.capabilities,
    };
  });

  return c.json({ object: "list", data: [...comboModels, ...modelData] }, 200, {
    "Access-Control-Allow-Origin": "*",
  });
});

// POST /v1/chat/completions
app.post("/v1/chat/completions", async (c) => {
  try {
    const principal = c.get("principal") as import("./admin/auth").AuthPrincipal | null | undefined;
    const adminCfg = c.get("adminConfig") ?? (await getAdminConfigShared(c.env));
    if (adminCfg.customProviders) {
      for (const [, cp] of ownEntries(adminCfg.customProviders)) {
        if (cp && typeof cp === "object") registerCustomProvider(cp.id, cp as any);
      }
    }

    // Large bodies avoid a full JSON.parse/JSON.stringify round-trip. The
    // helper peeks a bounded head/tail and hands the stream back untouched; if
    // the request is not eligible, it is drained and the normal path runs.
    const configuredThreshold = Number(c.env.LARGE_BODY_THRESHOLD_BYTES);
    const prepared = await prepareChatRequestBody(c.req.raw, {
      thresholdBytes:
        Number.isFinite(configuredThreshold) && configuredThreshold > 0
          ? configuredThreshold
          : undefined,
    });
    if (prepared.kind === "large") {
      const fast = await tryLargeBodyFastPath({
        env: c.env,
        adminCfg,
        principal: principal as any,
        ctx: safeExecutionCtx(c),
        body: prepared.body,
        requestHeaders: c.req.raw.headers,
      });
      if (fast) return fast;
    }

    // Read once as text: parsing from this string (instead of a second
    // c.req.json()) lets large, unmodified payloads be forwarded verbatim.
    const rawText =
      prepared.kind === "small" ? prepared.text : await prepared.body.readAllText();
    let body: ChatCompletionRequest;
    try {
      body = JSON.parse(rawText) as ChatCompletionRequest;
    } catch {
      return Response.json(
        { error: { message: "Invalid JSON body", type: "invalid_request_error" } },
        { status: 400 }
      );
    }

    if (typeof body.model !== "string" || !body.model.trim()) {
      return Response.json(
        {
          error: {
            message: "A top-level \"model\" field is required.",
            type: "invalid_request_error",
            code: "model_required",
          },
        },
        { status: 400 }
      );
    }

    if (principal && body.model && !isRequestModelAllowed(body.model, adminCfg, principal)) {
      return forbidden(body.model);
    }

    const parsedBody = body;
    const gs = adminCfg.gatewaySettings || {};
    const modalityEnabled = gs.enableModalityBridge ?? c.env.ENABLE_MODALITY_BRIDGE !== "false";
    const compressionEnabled = gs.enableContextCompression ?? c.env.ENABLE_CONTEXT_COMPRESSION !== "false";
    const defaultStyle = gs.defaultOutputStyle || c.env.DEFAULT_OUTPUT_STYLE;

    if (modalityEnabled) {
      body = await applyModalityBridge(body, c.env);
    }
    body = await augmentRequestWithWebSearch(body, c.env);
    if (compressionEnabled && body.compression !== false) {
      const skipLite = !rawBodyMayNeedLiteCompression(rawText);
      body = applyContextCompression(body, body.output_style || defaultStyle, skipLite);
    }

    // Only forward the raw string when nothing above replaced the request
    // object; the cascade/adapter still verify single-candidate + plain-OpenAI.
    // Inspect the parsed object (not just the raw head) so a gateway-only field
    // anywhere in the body is detected.
    const bodyUnchanged = body === parsedBody && !hasGatewayFields(parsedBody);
    return await dispatchWithCascade(
      body,
      c.env,
      safeExecutionCtx(c) as any,
      principal as any,
      adminCfg,
      bodyUnchanged ? rawText : undefined,
      true,
      // Route plan from the read-path middleware (provider order + filters).
      c.get("routePlan"),
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return new Response(
      JSON.stringify({ error: { message: msg, type: "internal_error" } }),
      { status: 500, headers: { "Content-Type": "application/json" } }
    );
  }
});

// POST /v1/messages (Anthropic native)
app.post("/v1/messages", async (c) => {
  try {
    const body = (await c.req.json()) as AnthropicMessagesRequest;
    const principal = c.get("principal") as import("./admin/auth").AuthPrincipal | null | undefined;
    const adminCfg = c.get("adminConfig") ?? (await getAdminConfigShared(c.env));
    if (adminCfg.customProviders) {
      for (const [, cp] of ownEntries(adminCfg.customProviders)) {
        if (cp && typeof cp === "object") registerCustomProvider(cp.id, cp as any);
      }
    }
    if (principal && body.model && !isRequestModelAllowed(body.model, adminCfg, principal)) {
      return forbidden(body.model);
    }
    const openAIBody = formatAnthropicToOpenAI(body);
    const stream = body.stream ?? false;
    const response = await dispatchWithCascade(
      openAIBody,
      c.env,
      safeExecutionCtx(c) as any,
      principal as any,
      adminCfg,
      undefined,
      true,
    );
    if (!response.ok && response.status === 403) {
      return response;
    }
    if (stream) {
      const transformer = createOpenAIToAnthropicTransformStream(body.model);
      const outStream = response.body ? response.body.pipeThrough(transformer) : null;
      return new Response(outStream, {
        headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
      });
    }
    const data = (await response.json()) as Record<string, unknown>;
    if (response.ok) {
      return c.json(formatOpenAIToAnthropic(data as any), 200);
    }
    return c.json(data, response.status as any);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return c.json({ type: "error", error: { type: "api_error", message: msg } }, 500);
  }
});

// POST /v1/responses (OpenAI Responses API compatibility)
app.post("/v1/responses", async (c) => {
  const body = (await c.req.json()) as Record<string, unknown>;
  const principal = c.get("principal") as import("./admin/auth").AuthPrincipal | null | undefined;
  const model = body.model as string;
  const adminCfg = c.get("adminConfig") ?? (await getAdminConfigShared(c.env));
  if (adminCfg.customProviders) {
    for (const [, cp] of ownEntries(adminCfg.customProviders)) {
      if (cp && typeof cp === "object") registerCustomProvider(cp.id, cp as any);
    }
  }
  if (principal && model && !isRequestModelAllowed(model, adminCfg, principal)) {
    return forbidden(model);
  }
  const chatReq: ChatCompletionRequest = {
    model,
    messages: body.input
      ? [{ role: "user", content: body.input as string }]
      : (body.messages as ChatCompletionRequest["messages"]) || [],
    temperature: body.temperature as number | undefined,
    max_tokens: (body.max_output_tokens as number | undefined) || (body.max_tokens as number | undefined),
    stream: body.stream as boolean | undefined,
  };
  return dispatchWithCascade(chatReq, c.env, safeExecutionCtx(c) as any, principal as any, adminCfg, undefined, true);
});

// POST /v1/search
app.post("/v1/search", async (c) => {
  try {
    const body = (await c.req.json()) as SearchRequest;
    if (!body.query) return c.json({ error: { message: "Parameter 'query' is required" } }, 400);
    // Unknown explicit provider → 400, not a silent auto-cascade answer.
    const badProvider = invalidSearchProvider(body.provider);
    if (badProvider) return badProvider;
    // Every provider down is a 502, not an empty 200 (P1-S15).
    return searchResponseStatus(await dispatchSearch(body, c.env));
  } catch (err: unknown) {
    return c.json({ error: { message: err instanceof Error ? err.message : String(err) } }, 500);
  }
});

// POST /v1/web/fetch
app.post("/v1/web/fetch", async (c) => {
  try {
    const cfg = await getAdminConfigShared(c.env);
    const body = (await c.req.json()) as { url: string; provider?: string };
    if (!body.url) return c.json({ error: { message: "Parameter 'url' is required" } }, 400);
    // Cascade: Jina Reader first, then Firecrawl (JS-rendered fallback). An
    // explicit `provider` in the request (or the active search engine when it
    // can fetch) moves that engine to the front. Each step honours its provider
    // switch and usability; see search/fetchCascade.
    if (body.provider !== undefined && body.provider !== null) {
      const wanted = String(body.provider).trim().toLowerCase();
      // A *search* provider name may be named here too (it runs first when it
      // can fetch, then the cascade); only an unknown id is rejected.
      const knownSearchProvider = getSearchProviderDefinition(wanted)?.category === "search";
      if (wanted && wanted !== "auto" && !FETCH_CASCADE_ORDER.includes(wanted as any) && !knownSearchProvider) {
        // An explicit fetch provider that is neither Jina nor Firecrawl used
        // to be ignored and the default cascade answered instead.
        return c.json(
          {
            error: {
              message: `Unknown web-fetch provider "${body.provider}". Use one of: ${FETCH_CASCADE_ORDER.join(", ")}.`,
              type: "invalid_request_error",
              code: "unknown_fetch_provider",
            },
          },
          400,
        );
      }
    }
    const { enabled, unusable } = await resolveFetchProviders(c.env, cfg);
    if (enabled.length === 0) {
      const notes = unusable.map((entry) => `${entry.id} (${entry.reason})`).join(", ");
      return c.json(
        {
          error: {
            message:
              `Web fetch is disabled: enable Jina Reader (keyless) or Firecrawl (needs an API key) ` +
              `in Providers → Web Fetch.${notes ? ` Unusable: ${notes}.` : ""}`,
          },
        },
        404
      );
    }
    const result = await dispatchFetchCascade(c.env, cfg, body.url, enabled, body.provider);
    return c.json(result.response);
  } catch (err: unknown) {
    return c.json({ error: { message: err instanceof Error ? err.message : String(err) } }, 500);
  }
});

// POST /v1/decide — decision models (clef-omni) via the native Workers AI
// binding. No cascade: the model exists on this provider only.
/** Largest `/v1/decide` body accepted (bytes); the state field has its own cap. */
export const MAX_DECIDE_BODY_BYTES = 256 * 1024;
export const MAX_DECIDE_STATE_BYTES = 64 * 1024;

/** 413 in the OpenAI error shape. */
function bodyTooLarge(message: string, limitBytes: number): Response {
  return Response.json(
    { error: { message, type: "invalid_request_error", code: "request_too_large", limit_bytes: limitBytes } },
    { status: 413 },
  );
}

app.post("/v1/decide", async (c) => {
  if (!c.env.AI) {
    return c.json(
      { error: { message: "Cloudflare Workers AI binding (env.AI) is not configured on this Worker.", type: "workers_ai_unavailable" } },
      502,
    );
  }
  // Reject by declared length before reading, and by actual length after
  // (chunked bodies have no Content-Length).
  const declaredLength = Number(c.req.header("Content-Length") || "");
  if (Number.isFinite(declaredLength) && declaredLength > MAX_DECIDE_BODY_BYTES) {
    return bodyTooLarge(`Request body exceeds ${MAX_DECIDE_BODY_BYTES} bytes`, MAX_DECIDE_BODY_BYTES);
  }
  let rawText: string;
  try {
    rawText = await c.req.text();
  } catch {
    return c.json({ error: { message: "Invalid request body", type: "invalid_request_error" } }, 400);
  }
  if (new TextEncoder().encode(rawText).length > MAX_DECIDE_BODY_BYTES) {
    return bodyTooLarge(`Request body exceeds ${MAX_DECIDE_BODY_BYTES} bytes`, MAX_DECIDE_BODY_BYTES);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return c.json({ error: { message: "Invalid JSON body", type: "invalid_request_error" } }, 400);
  }
  const body = (parsed ?? {}) as Record<string, unknown>;
  if (body.state !== undefined && body.state !== null) {
    const stateSize =
      typeof body.state === "string"
        ? new TextEncoder().encode(body.state).length
        : new TextEncoder().encode(JSON.stringify(body.state)).length;
    if (stateSize > MAX_DECIDE_STATE_BYTES) {
      return bodyTooLarge(`Field 'state' exceeds ${MAX_DECIDE_STATE_BYTES} bytes`, MAX_DECIDE_STATE_BYTES);
    }
  }
  const checked = validateDecisionRequest(body);
  if (!checked.ok) {
    return c.json({ error: { message: checked.error.message, type: "invalid_request_error", code: checked.error.code } }, 400);
  }
  const request = checked.request;
  const principal = c.get("principal");
  // Allowlist + RPM + budget (the endpoint bypasses the cascade).
  const decidedRefused = await guardApiRequest(c, request.model);
  if (decidedRefused) return decidedRefused;
  if (principal && !isModelAllowed(principal, request.model)) return forbidden(request.model);

  try {
    const startedAt = Date.now();
    const result = await c.env.AI.run(DECISION_MODEL as any, decisionBindingInput(request) as any);
    const promptTokens = decisionInputTokens(result);
    if (principal && promptTokens > 0) {
      // Same bookkeeping path as chat (`recordUsage` prices the provider); the
      // decision model bills input only.
      const usage = recordUsage(c.env, principal, "cloudflare-ai", promptTokens, 0);
      try {
        c.executionCtx.waitUntil(usage);
      } catch {
        await usage; // no ExecutionContext outside a Worker invocation (tests)
      }
    }
    return c.json(
      { object: "decision", model: request.model, decision: result, latency_ms: Date.now() - startedAt },
      200,
      { "X-EdgeRouter-Model": request.model },
    );
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    const badInput = /Bad input|required properties|invalid/i.test(detail);
    return c.json(
      {
        error: {
          message: badInput
            ? `Workers AI rejected the decision payload: ${detail}`
            : `Workers AI decision call failed: ${detail}`,
          type: badInput ? "invalid_request_error" : "workers_ai_error",
          code: badInput ? "decision_input_invalid" : "decision_failed",
        },
      },
      badInput ? 400 : 502,
    );
  }
});

// Images & Audio. These handlers predate the cascade and never saw the
// principal: gate them like the routed endpoints (allowlist + RPM + budget) so
// a restricted key cannot generate images / call speech with someone else's
// provider credentials. The body's optional `model` is checked too.
function guardedMediaHandler(handler: (c: any) => Promise<Response>) {
  return async (c: any) => {
    // No body read here: the endpoint's `model` is optional and the handlers
    // build their own payloads. The gate enforces the allowlist (key/allowed
    // providers), RPM and budget, which these handlers used to skip entirely.
    const refused = await guardApiRequest(c);
    if (refused) return refused;
    return handler(c);
  };
}

app.post("/v1/images/generations", guardedMediaHandler(handleGenerateImages));
app.post("/v1/images/edits", guardedMediaHandler(handleEditImages));
app.post("/v1/audio/speech", guardedMediaHandler(handleAudioSpeech));
app.post("/v1/audio/transcriptions", guardedMediaHandler(handleAudioTranscriptions));
app.post("/v1/audio/translations", guardedMediaHandler(handleAudioTranslations));

// OAuth — Antigravity / Google Cloud Code Assist
app.get("/api/oauth/antigravity/authorize-url", async (c) => {
  const redirectUri = "http://127.0.0.1:443/callback";
  const { clientId } = await getAntigravityOAuthCredentials(c.env);

  const state = crypto.randomUUID();
  if (c.env.OMNI_KEYS) {
    await c.env.OMNI_KEYS.put(`oauth_state:${state}`, "1", { expirationTtl: 600 });
  }

  const authUrl = getAntigravityAuthUrl(redirectUri, state, clientId);
  return c.json({ ok: true, authUrl, state, redirectUri });
});

app.get("/api/oauth/antigravity/authorize", async (c) => {
  const redirectUri = "http://127.0.0.1:443/callback";
  const { clientId } = await getAntigravityOAuthCredentials(c.env);

  const state = crypto.randomUUID();
  if (c.env.OMNI_KEYS) {
    await c.env.OMNI_KEYS.put(`oauth_state:${state}`, "1", { expirationTtl: 600 });
  }

  const authUrl = getAntigravityAuthUrl(redirectUri, state, clientId);
  return c.redirect(authUrl);
});

app.get("/api/oauth/antigravity/callback", async (c) => {
  const code = c.req.query("code");
  const state = c.req.query("state");

  if (!code) return c.text("Authorization code not provided by Google.", 400);

  if (c.env.OMNI_KEYS) {
    if (!state) return c.text("Missing state parameter — possible CSRF attempt.", 400);
    const stored = await c.env.OMNI_KEYS.get(`oauth_state:${state}`);
    if (!stored) return c.text("Invalid or expired state. Please restart the OAuth flow.", 400);
    await c.env.OMNI_KEYS.delete(`oauth_state:${state}`);
  }

  if (!c.env.OMNI_KEYS) {
    return c.text("OMNI_KEYS KV namespace is not configured — cannot persist OAuth tokens.", 503);
  }

  const redirectUri = "http://127.0.0.1:443/callback";

  try {
    const { clientId, clientSecret } = await getAntigravityOAuthCredentials(c.env);
    // Token exchange and the initial project discovery must use the same
    // sticky proxy as generation, otherwise the account's refresh token shows
    // up from a Cloudflare IP before moving to the residential proxy.
    const egress = resolveAntigravityEgress(c.env);
    const tokens = await exchangeAntigravityCode(
      code,
      redirectUri,
      clientId,
      clientSecret,
      egress
    );

    await upsertAntigravityAccount(c.env, {
      refreshToken: tokens.refresh_token,
      projectId: tokens.project_id || "",
      email: tokens.email || "",
    });

    return c.html(`<!DOCTYPE html><html><body style="font-family:Inter,system-ui,sans-serif;background:#1a1a1a;color:#ededed;padding:2.5rem;text-align:center">
      <div style="max-width:440px;margin:0 auto;background:#262626;border:1px solid #333;border-radius:14px;padding:2rem">
        <h2 style="color:#22c55e;margin:0 0 0.75rem">Google Account Connected</h2>
        <p style="color:#9ca3af;margin:0 0 1.25rem;font-size:14px">${tokens.email ? `Account: <b style="color:#ededed">${tokens.email}</b> · ` : ""}GCP Project: <code>${tokens.project_id ?? "auto"}</code></p>
        <a href="/providers/antigravity" style="display:inline-block;background:#E56A4A;color:#fff;text-decoration:none;padding:0.6rem 1.2rem;border-radius:10px;font-weight:600;font-size:14px">Back to Antigravity</a>
      </div>
      <script>try{window.opener&&window.opener.postMessage({type:"antigravity_oauth_success"},"*")}catch(e){}</script>
    </body></html>`);
  } catch (err: unknown) {
    return c.text(`Token exchange error: ${err instanceof Error ? err.message : String(err)}`, 500);
  }
});

app.post("/api/oauth/antigravity/import", async (c) => {
  const body = (await c.req.json()) as { token: string };
  if (!body.token) return c.json({ ok: false, error: "Empty token" }, 400);

  const inputStr = body.token.trim();

  if (inputStr.includes("code=") || inputStr.startsWith("http")) {
    try {
      const url = new URL(inputStr.startsWith("http") ? inputStr : `http://dummy?${inputStr}`);
      const code = url.searchParams.get("code") || inputStr;
      const state = url.searchParams.get("state");
      if (state && c.env.OMNI_KEYS) {
        await c.env.OMNI_KEYS.delete(`oauth_state:${state}`).catch(() => {});
      }
      const redirectUri = "http://127.0.0.1:443/callback";
      const { clientId, clientSecret } = await getAntigravityOAuthCredentials(c.env);
      const egress = resolveAntigravityEgress(c.env);
      const tokens = await exchangeAntigravityCode(
        code,
        redirectUri,
        clientId,
        clientSecret,
        egress
      );

      await upsertAntigravityAccount(c.env, {
        refreshToken: tokens.refresh_token,
        projectId: tokens.project_id || "",
        email: tokens.email || "",
      });

      return c.json({
        ok: true,
        message: `Authenticated successfully!${tokens.email ? ` Account: ${tokens.email} ·` : ""} Project: ${tokens.project_id || "auto"}`,
      });
    } catch (err: unknown) {
      return c.json(
        { ok: false, error: `Code exchange failed: ${err instanceof Error ? err.message : String(err)}` },
        400
      );
    }
  }

  let refreshToken = inputStr;
  let projectId = "";
  let email = "";

  if (refreshToken.startsWith("{")) {
    try {
      const parsed = JSON.parse(refreshToken) as Record<string, string>;
      refreshToken = parsed.refresh_token || parsed.token || "";
      projectId = parsed.project_id || parsed.cloudaicompanionProject || "";
      email = parsed.email || "";
    } catch {}
  }

  if (!refreshToken) {
    return c.json({ ok: false, error: "Missing or invalid refresh_token" }, 400);
  }

  try {
    const { clientId, clientSecret } = await getAntigravityOAuthCredentials(c.env);
    const egress = resolveAntigravityEgress(c.env);
    const renewed = await refreshAntigravityToken(refreshToken, clientId, clientSecret, egress);
    if (!projectId) {
      projectId = await discoverCompanionProject(renewed.access_token, egress).catch(() => "");
    }
    if (!email) {
      email = await fetchGoogleUserEmail(renewed.access_token, egress).catch(() => "");
    }
  } catch (err: unknown) {
    return c.json(
      { ok: false, error: `Invalid or rejected refresh token: ${err instanceof Error ? err.message : String(err)}` },
      400
    );
  }

  await upsertAntigravityAccount(c.env, { refreshToken, projectId, email });

  return c.json({
    ok: true,
    message: `Antigravity credentials validated and saved.${email ? ` Account: ${email} ·` : ""} Project: ${projectId}`,
  });
});

// Unified OAuth endpoints for all OAuth providers
app.post("/api/oauth/:provider/start", async (c) => {
  try {
    const provider = c.req.param("provider");
    const body = (await c.req.json().catch(() => ({}))) as {
      region?: string;
      startUrl?: string;
      authMethod?: string;
    };
    const result = await startProviderOAuth(c.env, provider, body);
    return c.json(result);
  } catch (err: unknown) {
    return c.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      400
    );
  }
});

app.post("/api/oauth/:provider/exchange", async (c) => {
  try {
    const provider = c.req.param("provider");
    const body = (await c.req.json().catch(() => ({}))) as {
      callbackUrl?: string;
      token?: string;
      code?: string;
      state?: string;
    };
    const input = body.callbackUrl || body.token || body.code || "";
    const result = await exchangeProviderOAuth(c.env, provider, input, body.state);
    return c.json(result);
  } catch (err: unknown) {
    return c.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      400
    );
  }
});

app.post("/api/oauth/:provider/poll", async (c) => {
  try {
    const provider = c.req.param("provider");
    const body = (await c.req.json().catch(() => ({}))) as { deviceCode?: string };
    if (!body.deviceCode) {
      return c.json({ ok: false, error: "deviceCode is required" }, 400);
    }
    const result = await pollProviderOAuth(c.env, provider, body.deviceCode);
    return c.json(result);
  } catch (err: unknown) {
    return c.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      400
    );
  }
});

// MCP Server
app.get("/api/mcp/sse", (c) => handleMcpSse(c.env));

app.post("/api/mcp/messages", async (c) => {
  // The caller's principal filters `list_providers` (like /v1/models).
  const principal = await resolvePrincipal(c, extractBearer(c));
  // Per-client SSE sessions (set by the `endpoint` event as `?sessionId=`).
  const sessionId = c.req.query("sessionId") || "";
  const body = (await c.req.json()) as {
    method: string;
    id: unknown;
    params?: { name: string; arguments: Record<string, unknown> };
  };
  if (body.method === "tools/list") {
    return c.json({ jsonrpc: "2.0", id: body.id, result: { tools: MCP_TOOLS_LIST } });
  }
  if (body.method === "tools/call") {
    try {
      const res = await executeMcpTool(body.params!.name, body.params!.arguments, c.env, { principal });
      return c.json({ jsonrpc: "2.0", id: body.id, result: res });
    } catch (e: unknown) {
      return c.json({ jsonrpc: "2.0", id: body.id, error: { message: e instanceof Error ? e.message : String(e) } }, 500);
    }
  }
  return c.json({ jsonrpc: "2.0", id: body.id, result: {} }, 200, sessionId ? { "X-MCP-Session-Id": sessionId } : {});
});

// Provider icons (public: rendered by <img>, never contains secrets).
// Custom providers get their logo auto-discovered on creation; built-in
// providers keep using the static /providers/<id>.png assets.
app.get("/api/provider-icons/:id", async (c) => {
  const id = c.req.param("id").trim().toLowerCase();
  if (!id || id.includes("/") || id.includes("..")) {
    return c.json({ error: { message: "Invalid provider id", type: "validation" } }, 400);
  }

  const icon = await getStoredProviderIcon(c.env, id);
  if (!icon) {
    return c.json({ error: { message: "Icon not found", type: "not_found" } }, 404);
  }

  return new Response(fromBase64(icon.data) as unknown as BodyInit, {
    status: 200,
    headers: {
      "Content-Type": icon.contentType,
      "Cache-Control": "public, max-age=300",
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": "inline",
    },
  });
});

// Admin API
app.route("/api/admin", adminRouter);

// Static Assets / SPA fallback
app.all("*", async (c) => {
  if (c.req.path.startsWith("/api/") || c.req.path.startsWith("/v1/")) {
    return c.json({ error: { message: "Not found", type: "not_found" } }, 404);
  }
  if (c.env.ASSETS) {
    return c.env.ASSETS.fetch(c.req.raw);
  }
  return c.text("EdgeRouter API", 200);
});

// Workers entrypoint: the Hono app (with `request()` for tests) plus the
// EgressDO class the `EGRESS` binding in wrangler.toml points at.
const worker = Object.assign(app, { fetch: app.fetch });

export default worker;
export { EgressDO } from "./routing/egress";
