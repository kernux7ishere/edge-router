import { Hono } from "hono";
import { cors } from "hono/cors";
import { listAllAvailableModels } from "./config/modelRegistry";
import {
  formatAnthropicToOpenAI,
  formatOpenAIToAnthropic,
  createOpenAIToAnthropicTransformStream,
} from "./adapters/anthropic";
import { aggregateOpenAISseToJson } from "./adapters/sseAggregate";
import {
  startProviderOAuth,
  exchangeProviderOAuth,
  pollProviderOAuth,
} from "./oauth/providers";
import { applyContextCompression } from "./compression/pipeline";
import { applyModalityBridge, ModalityGateError } from "./modality/bridge";
import { dispatchWithCascade, isRequestModelAllowed, recordRequestUsage } from "./routing/cascade";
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
import { guardApiRequest, handleRoutedRequest, stripRoutingFields } from "./models/readPath";
import { handleDecisions } from "./decisions/route";
import { handleModerations } from "./moderation/route";
import {
  buildModelsBody,
  buildModelsBodyForKinds,
  filterCompiledModelsForPrincipal,
  kindsOf,
  parseListKinds,
} from "./models/routeCache";
import { LIST_BITS, readSynced } from "./models/compile";
import { classifyModel } from "./models/classify";
import { KIND } from "./models/types";
import { getMany } from "./models/kvBatch";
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
  reloadAdminConfigKeys,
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
/** Memoize custom-provider registration per AdminConfig object identity. */
const registeredCustomConfigs = new WeakSet<object>();

function ensureCustomProvidersRegistered(adminCfg: import("./admin/store").AdminConfig | undefined): void {
  if (!adminCfg?.customProviders || registeredCustomConfigs.has(adminCfg)) return;
  for (const [, cp] of ownEntries(adminCfg.customProviders)) {
    if (cp && typeof cp === "object") registerCustomProvider(cp.id, cp as any);
  }
  registeredCustomConfigs.add(adminCfg);
}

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
      // ≤ 100 keys per KV bulk call (GET_BULK limit).
      return getMany(kv, keys);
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

// CORS — required for browser clients and IDEs. `/api/admin/*` keeps its own
// host-limited policy (src/admin/cors.ts): a blanket `*` here would overwrite it.
const clientCors = cors({
  origin: "*",
  allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowHeaders: ["*"],
  exposeHeaders: ["*"],
});
app.use("*", async (c, next) => {
  if (c.req.path === "/api/admin" || c.req.path.startsWith("/api/admin/")) return next();
  return clientCors(c, next);
});

// AUTH MIDDLEWARE — /v1/* routes (fail-closed)
app.use("/v1/*", async (c, next) => {
  const token = extractBearer(c);
  // Fetch the config once and share it with the handler via context, so the
  // same request does not clone the config several times.
  let cfg = await getAdminConfigShared(c.env);
  let principal = await resolvePrincipal(c, token, cfg);
  if (!principal && token && !token.startsWith("sk-")) {
    // Master token rotation may have happened on another isolate; re-resolve
    // once on a freshly read config before answering 401. Virtual (`sk-`) keys
    // already re-check and look up freshly issued records inside `resolvePrincipal`.
    const fresh = await reloadAdminConfigKeys(c.env, { force: true });
    if (fresh) {
      cfg = fresh;
      principal = await resolvePrincipal(c, token, cfg);
    }
  }
  if (!principal) return unauthorized();
  c.set("principal", principal);
  c.set("adminConfig", cfg);
  return next();
});

// Compiled-route read path (models with a `model:route:*` entry). It returns
// null for every request it does not own, and those fall through to the legacy
// handlers below unchanged.
app.use("/v1/*", async (c, next) => {
  // `/v1/decisions` has its own handler below: it wraps the upstream answer in
  // the `{object:"decision",model,decision,latency_ms}` envelope. Letting the
  // generic routed pass-through answer first would leak the raw upstream body
  // (the live symptom: `{…answers,usage}` with no `object`/`decision`).
  if (c.req.path === "/v1/decisions") return next();
  // Large chat payloads take the streaming fast path in POST /v1/chat/completions;
  // skipping compiled-route peeking here avoids cloning & reading multi-MB bodies twice.
  if (c.req.path === "/v1/chat/completions") {
    const contentLength = Number(c.req.header("content-length") || 0);
    const largeThreshold = Number(c.env.LARGE_BODY_THRESHOLD_BYTES) || 262144;
    if (Number.isFinite(contentLength) && contentLength > largeThreshold) {
      return next();
    }
  }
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
  // The MCP messages route reads it from context (QA-ROUND3 item 2).
  c.set("principal", principal as never);
  return next();
});

/**
 * `/api/v1/vscode/<token>/<rest>` → `/v1/<rest>`.
 *
 * `c.req.path` already carries the `/v1` prefix on some dispatches (Hono hands
 * the route `vscode/<token>/v1/models`, so the rebuilt URL is `…/v1/…`), and a
 * bare origin on `path: "…"` dispatches in tests. Working on the last two
 * segments keeps every form (`/v1/v1/models` becomes `/v1/models`).
 */
function vscodeAliasPath(c: { req: { path: string; url: string } }): string {
  const path = c.req.path || new URL(c.req.url).pathname;
  const parts = path.replace(/^\/+/, "").split("/");
  const marker = parts.lastIndexOf("vscode");
  const rest = marker === -1 ? parts : parts.slice(marker + 2);
  return `/${["v1", ...rest.filter((part) => part && part !== "v1")].join("/")}`;
}

// VS Code token alias: /api/v1/vscode/:token/* -> /v1/...
app.all("/api/v1/vscode/:token/*", async (c) => {
  const path = vscodeAliasPath(c);
  const url = new URL(c.req.url);
  url.pathname = path;
  // P1-A8: the `:token` segment is part of the path only, so it is rewritten
  // away. Turn it into `Authorization: Bearer <token>` (never logged) for the
  // forwarded request — unless the caller already sent its own Authorization,
  // which always wins. A client with neither reaches /v1/* unauthenticated and
  // gets the usual 401 there.
  const pathToken = (() => {
    try {
      // `c.req.path` is decoded already; the raw URL is still `…/vscode/…`.
      const raw = new URL(c.req.url).pathname.match(/^\/api\/(?:v1\/)?vscode\/([^/]+)/)?.[1];
      return decodeURIComponent(c.req.param("token") || raw || "");
    } catch {
      return "";
    }
  })();
  const newReq = new Request(url.toString(), c.req.raw);
  if (pathToken && !newReq.headers.has("Authorization")) {
    newReq.headers.set("Authorization", `Bearer ${pathToken}`);
  }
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

/** Derived store lists (`model:meta`/routes) when `model:list:*` is missing. */
let derivedStoreListsCache: { at: number; lists: Record<string, string[]> } | null = null;
async function deriveStoreLists(
  kv: import("./models/dict").DictKv,
): Promise<Record<string, string[]> | null> {
  if (derivedStoreListsCache && Date.now() - derivedStoreListsCache.at < 60_000) {
    return derivedStoreListsCache.lists;
  }
  try {
    const { listEntriesFromStore } = await import("./models/compile");
    const lists = await listEntriesFromStore(kv);
    if (lists.all.length === 0) return null;
    derivedStoreListsCache = { at: Date.now(), lists };
    return lists;
  } catch {
    return null;
  }
}

// GET /v1/models
app.get("/v1/models", async (c) => {
  // Compiled routes own the list when the store has it (single KV read, cached
  // 60 s per isolate); otherwise the legacy catalog below is used.
  const kv = c.env.OMNI_KEYS as unknown as import("./models/dict").DictKv | undefined;
  const kinds = parseListKinds(c.req.query("kind"));
  // Why the compiled store did not answer (diagnostic header on the reply).
  let fallbackReason: string | null = kv && kinds ? "no-store" : "no-kv";
  if (kv && kinds) {
    let ctxWaiter: { waitUntil(p: Promise<unknown>): void } | undefined;
    try {
      ctxWaiter = c.executionCtx;
    } catch {
      ctxWaiter = undefined;
    }
    // Compiled lists are authoritative only after a built-in Sync (`model:synced`).
    // `chat` has no stored key of its own (it is derived from `all`), so the
    // gate derives it exactly like the list reader does — otherwise a store
    // written before the derivation existed fell through to the legacy
    // catalog, which answers a different set and shape.
    const synced = await readSynced(kv);
    let body: string | null = null;
    if (synced) {
      // Single cached read via `buildModelsBodyForKinds` (60 s isolate cache +
      // SWR) instead of reading `model:list:*` twice on every `/v1/models` call.
      const candidate = await buildModelsBodyForKinds(kv, kinds, ctxWaiter);
      if (candidate !== '{"object":"list","data":[]}') {
        body = candidate;
      } else {
        // Confirm whether the list key exists (empty list) vs genuinely missing.
        const raw = await kv.get(`model:list:${kinds[0]}`);
        if (raw !== null || (kinds[0] === "chat" && (await kv.get("model:list:all")) !== null)) {
          body = candidate;
        }
      }
    }
    if (body !== null) {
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
    // The stored lists can be missing while the store itself is populated (a
    // sync that stopped before its last page, or one written by an older build
    // that only knew `provider/model` rows). Derive the lists from the store —
    // never answer the store's models with the legacy catalog, which imports
    // nothing from it (the live "205 models, no gemini" symptom).
    if (synced) {
      const healed = await deriveStoreLists(kv);
      if (healed) {
        let body = JSON.stringify({
          object: "list",
          data: healed[kinds[0]].map((frag) => JSON.parse(frag) as unknown),
        });
        const viewer = c.get("principal") as import("./admin/auth").AuthPrincipal | null | undefined;
        if (viewer && isPrincipalRestricted(viewer)) {
          const cfgForLists = c.get("adminConfig") ?? (await getAdminConfigShared(c.env));
          const providerIds = Array.from(
            new Set(listAllAvailableModels(cfgForLists).map((m) => m.providerId)),
          );
          const usable = await resolveUsableProviders(c.env, cfgForLists.providerStates, providerIds);
          body = filterCompiledModelsForPrincipal(body, {
            restricted: true,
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
            "X-EdgeRouter-Models-Source": "store-derived",
            "Access-Control-Allow-Origin": "*",
          },
        });
      }
    }
    // A missing compiled list (even when `synced`) must not hide legacy models:
    // fall through to the catalog below, which filters by kind and principal.
    fallbackReason = !synced ? "not-synced" : "list-missing";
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
  const allAvailableModels = listAllAvailableModels(adminCfg);
  const providerIds = Array.from(new Set(allAvailableModels.map((m) => m.providerId)));
  const usable = await resolveUsableProviders(c.env, adminCfg.providerStates, providerIds);
  const visibleModels = allAvailableModels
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

  // `?kind=` must filter here too. The compiled store is the normal answer,
  // but when it is unavailable this branch stands in for it: answering every
  // model for every kind (the old behaviour) made `?kind=chat` and
  // `?kind=images` look identical and reported no model as multi-kind.
  const kindBits = kinds ? kinds.reduce((acc, kind) => acc | LIST_BITS[kind], 0) : 0;
  const wantsAll = !kinds || kinds[0] === "all";
  const withKinds = visibleModels.map((m) => {
    const meta = classifyModel({ name: m.modelId, providerIds: [m.providerId] });
    return { entry: m, kind: meta.kind || KIND.CHAT };
  });
  const shown = wantsAll ? withKinds : withKinds.filter(({ kind }) => (kind & kindBits) !== 0);

  const modelData = shown.map(({ entry: m, kind }) => {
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
      kind,
      kinds: kindsOf(kind),
      pricing: m.pricing,
      context_length: m.context_length,
      capabilities: m.capabilities,
    };
  });
  const comboData = wantsAll
    ? comboModels
    : (kindBits & KIND.CHAT) !== 0
      ? comboModels
      : [];
  // Entries keep the catalog's object shape here (its established contract).
  // Clients should read both shapes; a verify script that assumed strings
  // crashed on this branch, which the fallback header now identifies.
  return c.json({ object: "list", data: [...comboData, ...modelData] }, 200, {
    "X-EdgeRouter-Models": "catalog",
    "X-EdgeRouter-Models-Fallback": fallbackReason || "unknown",
    "Access-Control-Allow-Origin": "*",
  });
});

// POST /v1/chat/completions
app.post("/v1/chat/completions", async (c) => {
  try {
    const principal = c.get("principal") as import("./admin/auth").AuthPrincipal | null | undefined;
    const adminCfg = c.get("adminConfig") ?? (await getAdminConfigShared(c.env));
    ensureCustomProvidersRegistered(adminCfg);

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

    // A guard/moderation model is never a chat model, with or without a
    // compiled route: refuse before anything is dispatched and point at the
    // endpoint that serves it.
    if (body.model && classifyModel({ name: body.model }).kind === KIND.MODERATION) {
      return c.json(
        {
          error: {
            message: `Model '${body.model}' is a moderation model and cannot be called on /v1/chat/completions. Use POST /v1/moderations instead.`,
            type: "invalid_request_error",
            classification: "model_not_supported",
            retryable: false,
            code: "model_not_supported_on_endpoint",
          },
        },
        400,
      );
    }

    const parsedBody = body;
    const gs = adminCfg.gatewaySettings || {};
    const modalityEnabled = gs.enableModalityBridge ?? c.env.ENABLE_MODALITY_BRIDGE !== "false";
    const compressionEnabled = gs.enableContextCompression ?? c.env.ENABLE_CONTEXT_COMPRESSION !== "false";
    const defaultStyle = gs.defaultOutputStyle || c.env.DEFAULT_OUTPUT_STYLE;

    if (modalityEnabled) {
      // The bridge may call Gemini on the admin's key (P1-A5): pass the caller
      // so the vision call is gated and charged to it.
      try {
        body = await applyModalityBridge(body, c.env, {
          principal: principal as import("./admin/auth").AuthPrincipal | null | undefined,
          ctx: safeExecutionCtx(c) as any,
          adminConfig: adminCfg,
        });
      } catch (err) {
        if (err instanceof ModalityGateError) return err.response;
        throw err;
      }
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
    ensureCustomProvidersRegistered(adminCfg);
    if (principal && body.model && !isRequestModelAllowed(body.model, adminCfg, principal)) {
      return forbidden(body.model);
    }

    // A guard/moderation model is never a chat model, with or without a
    // compiled route: refuse before anything is dispatched and point at the
    // endpoint that serves it.
    if (body.model && classifyModel({ name: body.model }).kind === KIND.MODERATION) {
      return c.json(
        {
          error: {
            message: `Model '${body.model}' is a moderation model and cannot be called on /v1/messages. Use POST /v1/moderations instead.`,
            type: "invalid_request_error",
            classification: "model_not_supported",
            retryable: false,
            code: "model_not_supported_on_endpoint",
          },
        },
        400,
      );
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
      c.get("routePlan"),
    );
    if (!response.ok) {
      return response;
    }
    if (stream) {
      const transformer = createOpenAIToAnthropicTransformStream(body.model);
      const outStream = response.body ? response.body.pipeThrough(transformer) : null;
      return new Response(outStream, {
        headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
      });
    }
    // P2-R4: the non-stream answer is not always JSON (an upstream error page,
    // a provider that streamed anyway). Parse only when it is, keep SSE intact
    // (aggregate it), and pass a non-JSON body through with its real status
    // instead of masking it as a 500.
    const type = response.headers.get("content-type") || "";
    if (type.includes("text/event-stream")) {
      const aggregate = await aggregateOpenAISseToJson(response, body.model);
      return new Response(aggregate.body, { status: aggregate.status, headers: aggregate.headers });
    }
    const raw = await response.text();
    let data: Record<string, unknown> = {};
    try {
      data = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
      return new Response(raw, {
        status: response.status,
        headers: { "Content-Type": type || "text/plain; charset=utf-8" },
      });
    }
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
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await c.req.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return c.json(
        { error: { message: "Invalid JSON body", type: "invalid_request_error" } },
        400,
      );
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return c.json(
      { error: { message: "Invalid JSON body", type: "invalid_request_error" } },
      400,
    );
  }
  const principal = c.get("principal") as import("./admin/auth").AuthPrincipal | null | undefined;
  const model = body.model as string;
  const adminCfg = c.get("adminConfig") ?? (await getAdminConfigShared(c.env));
  ensureCustomProvidersRegistered(adminCfg);
  if (principal && model && !isRequestModelAllowed(model, adminCfg, principal)) {
    return forbidden(model);
  }
  if (model && classifyModel({ name: model }).kind === KIND.MODERATION) {
    return c.json(
      {
        error: {
          message: `Model '${model}' is a moderation model and cannot be called on /v1/responses. Use POST /v1/moderations instead.`,
          type: "invalid_request_error",
          classification: "model_not_supported",
          retryable: false,
          code: "model_not_supported_on_endpoint",
        },
      },
      400,
    );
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
  return dispatchWithCascade(
    chatReq,
    c.env,
    safeExecutionCtx(c) as any,
    principal as any,
    adminCfg,
    undefined,
    true,
    c.get("routePlan"),
  );
});

// POST /v1/search
app.post("/v1/search", async (c) => {
  try {
    // QA-ROUND3 item 2: a virtual key may not use search outside RPM/budget.
    const refused = await guardApiRequest(c);
    if (refused) return refused;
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
    const refused = await guardApiRequest(c);
    if (refused) return refused;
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

// POST /v1/moderations — guard models (Workers AI text classification).
app.post("/v1/moderations", async (c) => handleModerations(c as never));

// POST /v1/decisions — the single decision endpoint (clef-omni + any other
// decision model through its compiled route). `/v1/decide` was removed.
app.post("/v1/decisions", async (c) => handleDecisions(c as never));

// POST /v1/rerank — compiled routes answer in the `/v1/*` middleware above;
// this fallback handles uncompiled Workers AI rerankers directly and ensures
// invalid/unknown rerank calls return structured JSON instead of SPA HTML.
app.post("/v1/rerank", async (c) => {
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await c.req.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return c.json(
        { error: { message: "Request body must be a JSON object", type: "invalid_request_error", classification: "invalid_request", retryable: false } },
        400,
      );
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return c.json(
      { error: { message: "Invalid JSON body", type: "invalid_request_error", classification: "invalid_request", retryable: false } },
      400,
    );
  }
  const model = typeof body.model === "string" ? body.model.trim() : "";
  if (!model) {
    return c.json(
      { error: { message: "Field 'model' is required.", type: "invalid_request_error", classification: "invalid_request", retryable: false } },
      400,
    );
  }
  const refused = await guardApiRequest(c, model);
  if (refused) return refused;

  if ((classifyModel({ name: model }).kind & KIND.RERANK) === 0) {
    return c.json(
      {
        error: {
          message: `Model '${model}' is not a rerank model.`,
          type: "invalid_request_error",
          classification: "model_not_supported",
          retryable: false,
        },
      },
      400,
    );
  }

  const stripped = model.replace(/^cloudflare-ai\//i, "").replace(/^cf\//i, "");
  if (stripped.startsWith("@cf/") || /^cloudflare-ai\//i.test(model)) {
    if (!c.env.AI) {
      return c.json(
        {
          error: {
            message: "Cloudflare Workers AI binding (env.AI) is missing.",
            type: "api_error",
            classification: "unavailable",
            retryable: true,
          },
        },
        503,
      );
    }
    try {
      const output = await c.env.AI.run(stripped as never, stripRoutingFields(body) as never);
      recordRequestUsage(c.env, c.get("principal"), "cloudflare-ai", 0, 0, safeExecutionCtx(c));
      return c.json(output as Record<string, unknown>, 200, { "X-EdgeRouter-Model": model });
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err);
      return c.json(
        {
          error: {
            message: `Workers AI rerank model '${stripped}' failed: ${detail}`,
            type: "api_error",
            classification: "other_error",
            retryable: false,
            upstream: detail,
          },
        },
        502,
      );
    }
  }

  return c.json(
    {
      error: {
        message: `No compiled route found for rerank model '${model}'. Sync models or specify a Workers AI rerank model.`,
        type: "invalid_request_error",
        classification: "model_not_found",
        retryable: false,
      },
    },
    404,
  );
});

/**
 * Images/audio predate the cascade and never saw the principal: gate them like
 * the routed endpoints (allowlist + RPM + budget) so a restricted key cannot
 * use someone else's provider credentials.
 */
function guardedMediaHandler(handler: (c: any) => Promise<Response>) {
  return async (c: any) => {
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
      const refused = await guardApiRequest(c);
      if (refused) return refused;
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
    const res = await c.env.ASSETS.fetch(c.req.raw);
    if (c.req.path.startsWith("/providers/")) {
      const contentType = (res.headers.get("content-type") || "").toLowerCase();
      const isImageExt = /\.(png|svg|webp|ico)$/i.test(c.req.path);
      if (res.status === 404 || (isImageExt && contentType.includes("text/html"))) {
        return new Response("Not Found", { status: 404 });
      }
    }
    return res;
  }
  if (c.req.path.startsWith("/providers/")) {
    return new Response("Not Found", { status: 404 });
  }
  return c.text("EdgeRouter API", 200);
});

// Kept for existing imports (`tests/decide-size-limits.test.ts`); the values
// live with the handler. A *type-only* re-export keeps the Workers entrypoint
// exporting only `default` and `EgressDO` — a value re-export made workerd treat
// the constant as another entrypoint ("Incorrect type for map entry").
export type { MAX_DECISIONS_BODY_BYTES as MAXDecideBodyBytes } from "./decisions/route";

// Workers entrypoint: the Hono app (with `request()` for tests) plus the
// EgressDO class the `EGRESS` binding in wrangler.toml points at.
const worker = Object.assign(app, { fetch: app.fetch });

export default worker;
export { EgressDO } from "./routing/egress";
