import { Hono } from "hono";
import { PROVIDER_REGISTRY, getProviderConfig, registerCustomProvider } from "@/config/providers";
import {
  getAdminConfig,
  getAdminConfigShared,
  mutateAdminConfig,
  deleteCombo,
  getAdminConfigFresh,
  peekStoredAdminConfig,
  waitForConfig,
  markComboCreated,
  clearComboMarker,
  comboMarkerExists,
  markVirtualKeyCreated,
  markVirtualKeyRevoked,
  slugifyProviderId,
  appendProviderKeys,
  appendProviderCredentials,
  batchGetStoredProviderCredentials,
  getStoredProviderCredentials,
  setStoredProviderCredentials,
  updateProviderCredential,
  reorderProviderCredentials,
  removeProviderKeys,
  removeProviderKeyByIndex,
  getCustomProviderKeys,
  setProviderBaseUrl,
  setProviderProxyUrl,
  setProxyRelayUrl,
  upsertProxyPool,
  deleteProxyPool,
  setProviderProxyAssignment,
  getAntigravityOAuthCredentials,
  type CustomProvider,
  type ComboConfig,
  type ComboTarget,
  type GatewaySettings,
  type ProxyStrategy,
  type AdminSearchConfig,
  type AdminConfig,
} from "./store";
import {
  adminAuthBlocked,
  extractBearer,
  maskSecret,
  recordAdminAuthFailure,
  recordAdminAuthSuccess,
  resolvePrincipal,
  unauthorized,
} from "./auth";
import { adminCorsMiddleware } from "./cors";
import { getProviderCredentials, markKeyRateLimited, selectActiveCredential } from "@/routing/keyPool";
import {
  flushVirtualKeyCounters,
  flushPendingUsage,
  getAllUsageSummaries,
  getUsageSummary,
  inspectUsage,
  loadVirtualKeyCounters,
} from "@/routing/costTracker";
import type { EnvBindings } from "@/types/provider";
import { getCircuitStatus, resetCircuit } from "@/routing/circuitBreaker";
import { getStaticCatalog, listAllAvailableModels } from "@/config/modelRegistry";
import { buildModelsUrl, normalizeProviderId } from "@/config/providerAliases";
import { EGRESS_REGIONS, isEgressRegion, isEgressMode, resolveEgress } from "@/routing/egress";
import {
  SEARCH_PROVIDERS,
  SEARCH_PROVIDER_ORDER,
  FETCH_PROVIDER_ORDER,
  isSearchProviderId,
  getSearchProviderDefinition,
} from "@/config/searchProviders";
import { normalizeSearchOrder } from "@/search/dispatcher";
import { normalizeFetchOrder } from "@/search/fetchCascade";
import {
  encodeRelayProxy,
  isValidProxyUrl,
  proxiedFetch,
  isValidUpstreamProxyUrl,
  maskProxyUrl,
  RELAY_PROXY_HEADER,
  relayControlUrl,
  supportsUpstreamProxy,
} from "@/config/upstreamProxy";
import { discoverModels } from "./modelDiscovery";
import { classifyError, executeDirectProviderTest } from "./providerTest";
import { resolveRequestProxy } from "@/routing/proxyResolver";
import { fetchConnectionQuotaCached, listAndProbeQuotas } from "./quotaTracker";
import { getSearchProviderBaseUrl } from "@/search/providers";
import {
  compileProviderModels,
  removeCompiledModels,
  canonOf,
  providerModelList,
  routeTargetsFor,
  setModelOverride,
  syncModelsBatch,
  takeLastModelSyncError,
  peekLastModelSyncError,
  enabledTargets,
  listCompiledProviders,
  syncCoverage,
  countCompiledList,
} from "./modelRoutes";
import {
  discoverAndStoreProviderIcon,
  removeStoredProviderIcon,
} from "./providerIcons";
import { validateSafeOutboundUrl } from "@/config/urlSafety";

export { classifyError, executeDirectProviderTest };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const adminRouter = new Hono<{ Bindings: EnvBindings; Variables: any }>();

// Admin CORS: replaces the global `origin: "*"` policy. `index.ts` must skip
// `/api/admin/*` in its global cors middleware (see admin/cors.ts). A refused
// origin gets no `Access-Control-Allow-Origin`, so a cross-site page cannot
// read admin responses.
adminRouter.use("*", async (c, next) => {
  const response = await adminCorsMiddleware(c as any, next);
  return response as any;
});

// Admin auth middleware — fail-closed, requires master AUTH_TOKEN, and rate
// limited per client IP: repeated failures (wrong/missing token, a brute-force
// against any `/api/admin/*` route) are answered 429 after
// ADMIN_AUTH_MAX_FAILURES inside ADMIN_AUTH_WINDOW_MS.
adminRouter.use("*", async (c, next) => {
  const blocked = adminAuthBlocked(c as any);
  if (blocked) return blocked as any;
  const token = extractBearer(c);
  const principal = await resolvePrincipal(c, token);
  if (!principal || principal.kind !== "master") {
    recordAdminAuthFailure(c as any);
    return unauthorized() as any;
  }
  recordAdminAuthSuccess(c as any);
  return next();
});

async function validateSearchProviderKey(
  id: string,
  apiKey: string,
  env: EnvBindings
): Promise<{ valid: boolean; error?: string }> {
  const definition = SEARCH_PROVIDERS[id];
  if (!definition) return { valid: false, error: "Unknown search provider" };
  if (!definition.requiresKey) return { valid: true };
  if (!apiKey.trim()) return { valid: false, error: "API key is required" };

  const req = { query: "edge-router connectivity check", limit: 1 } as any;
  try {
    if (id === "serper") {
      const { searchWithSerper } = await import("@/search/serper");
      await searchWithSerper(req, apiKey);
    } else if (id === "tavily") {
      const { searchWithTavily } = await import("@/search/tavily");
      await searchWithTavily(req, apiKey);
    } else if (id === "jina-reader") {
      const { fetchWithJinaReader } = await import("@/search/jina");
      await fetchWithJinaReader("https://example.com", { apiKey });
    } else {
      const extras = await import("@/search/extras");
      const driver =
        id === "firecrawl" ? extras.searchWithFirecrawl : id === "exa" ? extras.searchWithExa : null;
      if (!driver) return { valid: true };
      await driver(req, apiKey);
    }
    return { valid: true };
  } catch (err: unknown) {
    return { valid: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function buildSearchProviderItems(
  env: EnvBindings,
  cfg: Awaited<ReturnType<typeof getAdminConfig>>
): Promise<any[]> {
  return Promise.all(
    Object.values(SEARCH_PROVIDERS).map(async (definition) => {
      const id = definition.id;
      const storedCreds = await getStoredProviderCredentials(env, id);
      const effectiveCreds = await getProviderCredentials(env, id);
      const enabledStored = storedCreds.filter((cred) => cred.enabled !== false).length;
      const hasEnvKey = effectiveCreds.length > enabledStored;
      const baseUrl = getSearchProviderBaseUrl(env, cfg, id);

      return {
        id,
        name: definition.name,
        isBuiltIn: true,
        enabled: cfg.providerStates?.[id]?.enabled ?? true,
        keyStrategy: cfg.providerSettings?.[id]?.keyStrategy ?? "priority",
        baseUrl,
        defaultBaseUrl: definition.defaultBaseUrl || "",
        hasCustomEndpoint: false,
        proxyUrl: cfg.providerProxyUrls?.[id] || "",
        hasProxy: Boolean(cfg.providerProxyUrls?.[id]),
        supportsProxy: false,
        authType: definition.authType,
        hasOAuth: false,
        authModes: definition.supportsApiKey ? ["apikey"] : [],
        category: definition.category,
        roles: definition.roles,
        providerType: definition.category,
        requiresKey: definition.requiresKey,
        requiresUrl: Boolean(definition.requiresUrl),
        supportsApiKey: definition.supportsApiKey,
        description: definition.description,
        website: definition.website,
        apiKeyUrl: definition.apiKeyUrl,
        signupUrl: definition.signupUrl,
        notice: definition.notice,
        protocol: definition.category,
        models: [],
        allModels: [],
        freeTier: !definition.requiresKey,
        supportsStreaming: false,
        supportsTools: false,
        supportsVision: false,
        keyCount: storedCreds.length,
        hasEnvKey,
        keys: storedCreds.map((cred) => maskSecret(cred.apiKey)),
        credentials: storedCreds.map((item, idx) => ({
          id: item.id || `idx_${idx}`,
          index: idx,
          name: item.name || `Key #${idx + 1}`,
          maskedKey: maskSecret(item.apiKey),
          priority: item.priority ?? idx + 1,
          enabled: item.enabled !== false,
          createdAt: item.createdAt,
          ...(item.disabledReason ? { disabledReason: item.disabledReason } : {}),
          ...(item.disabledAt ? { disabledAt: item.disabledAt } : {}),
          ...(item.proxyPoolId ? { proxyPoolId: item.proxyPoolId } : {}),
        })),
      };
    })
  );
}

// ---------------------------------------------------------------------------
// GET /config — API key values masked, never returned in cleartext
// ---------------------------------------------------------------------------
adminRouter.get("/config", async (c) => {
  // The dashboard blocks its whole UI on this call: an unexpected throw must
  // still answer JSON (with a reason) instead of an opaque text/plain 500.
  try {
    return await buildConfigResponse(c);
  } catch (err) {
    console.error("[admin] /config failed:", err);
    return c.json(
      {
        error: {
          message: `Failed to build the admin config: ${err instanceof Error ? err.message : String(err)}`,
          type: "admin_config_error",
        },
      },
      500,
    );
  }
});

/**
 * The provider's effective egress route for the dashboard: the stored setting
 * or the historical default, plus the regions the picker offers.
 */
function egressView(cfg: AdminConfig, id: string) {
  const ps = cfg.providerSettings?.[id];
  const effective = resolveEgress(id, ps ? { mode: ps.egressMode, region: ps.egressRegion } : undefined);
  return {
    mode: ps?.egressMode ?? null,
    region: ps?.egressRegion ?? null,
    effective,
    regions: EGRESS_REGIONS,
  };
}

async function buildConfigResponse(c: any) {
  const cfg = await getAdminConfig(c.env);

  // Pre-warm all stored provider credentials in ≤ 2 batched KV reads instead
  // of 30–56 per-provider reads (staying well within Workers' 50-subrequest limit).
  const allProviderIds = [
    ...Object.keys(PROVIDER_REGISTRY),
    ...Object.keys(cfg.customProviders || {}),
    ...Object.values(SEARCH_PROVIDERS).map((d) => d.id),
  ];
  await batchGetStoredProviderCredentials(c.env, allProviderIds);

  const builtInPromises = Object.entries(PROVIDER_REGISTRY).map(async ([id, staticCfg]) => {
    try {
      if (!Object.prototype.hasOwnProperty.call(PROVIDER_REGISTRY, id)) return null;
      const state = cfg.providerStates[id]?.enabled ?? true;
      const removed = new Set(cfg.removedModels?.[id] || []);
      const customModels = (cfg.customModels[id] || []).filter((m) => !removed.has(m));
      const rawBase =
        staticCfg.models && staticCfg.models.length > 0 ? staticCfg.models : getStaticCatalog(id) || [];
      const baseModels = rawBase.filter((m) => !removed.has(m));
      const mergedModels = [...baseModels, ...customModels.filter((m) => !baseModels.includes(m))];
      const finalModels = mergedModels.filter((m) => cfg.modelStates[id + "/" + m]?.enabled !== false);
      const storedCreds = await getStoredProviderCredentials(c.env, id);
      const effectiveCreds = await getProviderCredentials(c.env, id);
      const keys = storedCreds.map((item) => item.apiKey);
      const effectiveBaseUrl = staticCfg.baseUrl || "";
      return {
        id,
        name: staticCfg.name,
        isBuiltIn: true,
        enabled: state,
        keyStrategy: cfg.providerSettings?.[id]?.keyStrategy ?? "priority",
        egress: egressView(cfg, id),
        baseUrl: effectiveBaseUrl,
        defaultBaseUrl: staticCfg.baseUrl || "",
        hasCustomEndpoint: false,
        proxyUrl: cfg.providerProxyUrls?.[id] || "",
        hasProxy: Boolean(cfg.providerProxyUrls?.[id]),
        supportsProxy: supportsUpstreamProxy(id, staticCfg.protocol),
        authType: staticCfg.authType,
        hasOAuth: Boolean(staticCfg.hasOAuth),
        authModes: staticCfg.authModes,
        category: staticCfg.category,
        website: staticCfg.website,
        apiKeyUrl: staticCfg.apiKeyUrl,
        signupUrl: staticCfg.signupUrl,
        notice: staticCfg.notice,
        protocol: staticCfg.protocol || "openai",
        models: finalModels,
        allModels: mergedModels,
        freeTier: staticCfg.freeTier,
        supportsStreaming: staticCfg.supportsStreaming,
        supportsTools: staticCfg.supportsTools,
        supportsVision: staticCfg.supportsVision,
        keyCount: keys.length,
        hasEnvKey: effectiveCreds.length > storedCreds.filter((c) => c.enabled !== false).length,
        keys: keys.map(maskSecret),
        credentials: storedCreds.map((item, idx) => {
          let email: string | undefined;
          let rawForMask = item.apiKey;
          if (item.apiKey.trim().startsWith("{")) {
            try {
              const p = JSON.parse(item.apiKey);
              if (typeof p.email === "string" && p.email) email = p.email;
              rawForMask = String(p.accessToken || p.access_token || p.apiKey || p.refreshToken || item.apiKey);
            } catch {}
          }
          return {
            id: item.id || `idx_${idx}`,
            index: idx,
            name: item.name || email || `Key #${idx + 1}`,
            ...(email ? { email } : {}),
            maskedKey: maskSecret(rawForMask),
            priority: item.priority ?? idx + 1,
            enabled: item.enabled !== false,
            createdAt: item.createdAt,
            ...(item.disabledReason ? { disabledReason: item.disabledReason } : {}),
            ...(item.disabledAt ? { disabledAt: item.disabledAt } : {}),
            ...(item.proxyPoolId ? { proxyPoolId: item.proxyPoolId } : {}),
          };
        }),
      };
    } catch (err) {
      // One provider card failing must not blank the whole dashboard.
      console.error(`[admin] /config: provider ${id} failed:`, err);
      return null;
    }
  });

  const customPromises = Object.entries(cfg.customProviders).map(async ([id, cp]) => {
    try {
      if (!Object.prototype.hasOwnProperty.call(cfg.customProviders, id)) return null;
      const storedCreds = await getStoredProviderCredentials(c.env, id);
      const effectiveCreds = await getProviderCredentials(c.env, id);
      const keys = storedCreds.map((item) => item.apiKey);
      const removed = new Set(cfg.removedModels?.[id] || []);
      const allModels = (cp.models || []).filter((m) => !removed.has(m));
      const finalModels = allModels.filter((m) => cfg.modelStates[id + "/" + m]?.enabled !== false);
      const customBaseUrl = cfg.providerBaseUrls?.[id];
      return {
        id,
        name: cp.name,
        isBuiltIn: false,
        enabled: cfg.providerStates[id]?.enabled ?? true,
        keyStrategy: cfg.providerSettings?.[id]?.keyStrategy ?? "priority",
        egress: egressView(cfg, id),
        baseUrl: customBaseUrl || cp.baseUrl,
        defaultBaseUrl: cp.baseUrl,
        hasCustomEndpoint: Boolean(customBaseUrl),
        proxyUrl: cfg.providerProxyUrls?.[id] || "",
        hasProxy: Boolean(cfg.providerProxyUrls?.[id]),
        supportsProxy: supportsUpstreamProxy(id, cp.protocol),
        authType: cp.protocol === "anthropic" ? "anthropic" : "bearer",
        protocol: cp.protocol,
        models: finalModels,
        allModels,
        freeTier: cp.freeTier,
        supportsStreaming: cp.supportsStreaming,
        supportsTools: cp.supportsTools,
        supportsVision: cp.supportsVision,
        iconUrl: cp.iconUrl,
        iconUpdatedAt: cp.iconUpdatedAt,
        keyCount: keys.length,
        hasEnvKey: effectiveCreds.length > storedCreds.filter((c) => c.enabled !== false).length,
        keys: keys.map(maskSecret),
        credentials: storedCreds.map((item, idx) => ({
          id: item.id || `idx_${idx}`,
          index: idx,
          name: item.name || `Key #${idx + 1}`,
          maskedKey: maskSecret(item.apiKey),
          priority: item.priority ?? idx + 1,
          enabled: item.enabled !== false,
          createdAt: item.createdAt,
          ...(item.disabledReason ? { disabledReason: item.disabledReason } : {}),
          ...(item.disabledAt ? { disabledAt: item.disabledAt } : {}),
          ...(item.proxyPoolId ? { proxyPoolId: item.proxyPoolId } : {}),
        })),
      };
    } catch (err) {
      // One provider card failing must not blank the whole dashboard.
      console.error(`[admin] /config: provider ${id} failed:`, err);
      return null;
    }
  });

  const [builtInProviders, customProvidersList, searchProvidersList] = await Promise.all([
    Promise.all(builtInPromises),
    Promise.all(customPromises),
    // The search-engine cards are optional: a failure there must not blank the
    // provider list (the same class as a broken provider row).
    buildSearchProviderItems(c.env, cfg).catch((err) => {
      console.error("[admin] /config: search providers failed:", err);
      return [] as any[];
    }),
  ]);

  // Machine-readable model classification (for the Providers page badges).
  // A corrupt `model:meta` must not blank the dashboard: report it and serve {}.
  const metaState = await (async () => {
    try {
      const kv = c.env.OMNI_KEYS as unknown as import("@/models/dict").DictKv | undefined;
      if (!kv) return { meta: {}, corrupt: false };
      const { readMetaMapSafe } = await import("@/models/dict");
      const meta = await readMetaMapSafe(kv);
      return { meta: meta ?? {}, corrupt: meta === null };
    } catch {
      return { meta: {}, corrupt: true };
    }
  })();
  const modelSynced = c.env.OMNI_KEYS
    ? await (await import("@/models/compile")).readSynced(c.env.OMNI_KEYS as unknown as import("@/models/dict").DictKv)
    : false;
  return c.json({
    modelSynced,
    modelMeta: metaState.meta,
    modelMetaCorrupt: metaState.corrupt,
    providers: [
      ...builtInProviders.filter(Boolean),
      ...customProvidersList.filter(Boolean),
      ...searchProvidersList,
    ],
    hasKV: Boolean(c.env.OMNI_KEYS),
    hasAI: Boolean(c.env.AI),
    providerStates: cfg.providerStates,
    modelStates: cfg.modelStates,
    customModels: cfg.customModels,
    removedModels: cfg.removedModels || {},
    proxyPools: Object.values(cfg.proxyPools || {}).map((pool) => ({
      ...pool,
      entries: pool.entries.map((entry) => ({
        ...entry,
        url: maskProxyUrl(entry.url),
        // A malformed stored URL must not take the whole dashboard down.
        hasCredentials: (() => {
          try {
            const u = new URL(entry.url);
            return Boolean(u.username || u.password);
          } catch {
            return false;
          }
        })(),
      })),
    })),
    proxyAssignments: Object.fromEntries(
      Object.entries(cfg.proxyAssignments || {}).filter(([, a]) => a && a.poolId && a.poolId !== "none"),
    ),
    proxyRelayUrl: cfg.gatewaySettings?.proxyRelayUrl || "",
    customProviders: Object.fromEntries(
      Object.entries(cfg.customProviders)
        .filter(([, cp]) => Boolean(cp) && typeof cp === "object")
        .map(([id, cp]) => [id, { ...cp, apiKeys: (cp.apiKeys || []).map(maskSecret) }])
    ),
  });
}

adminRouter.post("/providers/:id/toggle", async (c) => {
  const id = normalizeProviderId(c.req.param("id"));
  const parsed = await readBodyStrict(c, { allowEmpty: true });
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as { enabled?: boolean };
  const enabled = typeof body.enabled === "boolean" ? body.enabled : undefined;
  const cfg = await mutateAdminConfig(c.env, (cfg) => {
    const known = PROVIDER_REGISTRY[id] || cfg.customProviders[id] || isSearchProviderId(id);
    const current = cfg.providerStates[id]?.enabled ?? (known ? true : false);
    cfg.providerStates[id] = { enabled: enabled ?? !current };
  });
  // P1-S8: the compile result is reported (and a failed compile is `ok: false`)
  // so a provider toggled on with broken routes is visible instead of 200 ok.
  let compiled: { ok: boolean; routes?: number; lists?: number; error?: string } | null = null;
  const finalState = cfg.providerStates[id]?.enabled !== false;
  if (!finalState) {
    const all = routeTargetsFor(cfg, id).allModels.map((modelId) => ({ providerId: id, modelId }));
    compiled = await removeCompiled(c.env, all);
  } else {
    compiled = await compileProvider(c.env, cfg, id, { useDict: false });
  }
  return c.json({
    ok: compiled?.ok !== false,
    id,
    enabled: finalState,
    providerStates: cfg.providerStates,
    compiled,
  });
});

const KEY_STRATEGIES = new Set(["priority", "round-robin", "random", "least-used"]);

/**
 * GET /providers/:id — one provider entry, built by the same code as
 * `/api/admin/config` so both views can never disagree (404 for an id that is
 * neither built in nor a custom provider).
 */
adminRouter.get("/providers/:id", async (c) => {
  const id = normalizeProviderId(c.req.param("id"));
  const cfg = await getAdminConfig(c.env);
  const known = Object.prototype.hasOwnProperty.call(PROVIDER_REGISTRY, id) || Boolean(cfg.customProviders?.[id]);
  if (!known) {
    return c.json({ error: { message: `Provider "${id}" not found.`, type: "not_found", code: "provider_not_found" } }, 404);
  }
  // `buildConfigResponse` answers a Response (it calls `c.json`).
  const full = (await (await buildConfigResponse(c)).json()) as { providers: Array<{ id: string }> };
  const provider = full.providers.find((p) => p.id === id);
  if (!provider) {
    return c.json({ error: { message: `Provider "${id}" not found.`, type: "not_found", code: "provider_not_found" } }, 404);
  }
  return c.json(provider);
});

/**
 * POST /providers/:id/egress — where this provider reaches the internet.
 *
 * Body: `{ mode: "direct" | "do", region?: <location hint> }`. `null`/absent
 * mode clears the setting and restores the historical default (`gemini` → DO
 * in `wnam`, every other provider → direct). The region only applies to "do"
 * and must be a Cloudflare Durable Object location hint; anything else is a
 * 400 so a typo cannot silently move a provider to the wrong place.
 */
adminRouter.post("/providers/:id/egress", async (c) => {
  const id = normalizeProviderId(c.req.param("id"));
  const parsed = await readBodyStrict(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as { mode?: unknown; region?: unknown; clear?: unknown };
  const clear = body.clear === true || body.mode === null || body.mode === undefined;
  const mode = clear ? undefined : body.mode;
  if (!clear && !isEgressMode(mode)) {
    return c.json(
      { error: { message: 'mode must be "direct" or "do"', type: "validation", code: "invalid_egress_mode" } },
      400,
    );
  }
  const rawRegion = typeof body.region === "string" ? body.region.trim() : "";
  const region = clear || rawRegion === "" ? undefined : rawRegion;
  // A region without the DO is meaningless; reject instead of storing a value
  // that would be ignored.
  if (region !== undefined && mode !== "do") {
    return c.json(
      { error: { message: 'region only applies when mode is "do"', type: "validation", code: "egress_region_requires_do" } },
      400,
    );
  }
  if (region !== undefined && !isEgressRegion(region)) {
    return c.json(
      {
        error: {
          message: `Invalid egress region "${region}". Valid regions: ${EGRESS_REGIONS.join(", ")}.`,
          type: "validation",
          code: "invalid_egress_region",
          regions: EGRESS_REGIONS,
        },
      },
      400,
    );
  }
  const cfg = await mutateAdminConfig(c.env, (next) => {
    if (!next.providerSettings) next.providerSettings = {};
    const current = { ...(next.providerSettings[id] || {}) };
    if (clear) {
      delete current.egressMode;
      delete current.egressRegion;
    } else {
      current.egressMode = mode as "direct" | "do";
      if (region === undefined) delete current.egressRegion;
      else current.egressRegion = region;
    }
    if (Object.keys(current).length === 0) delete next.providerSettings[id];
    else next.providerSettings[id] = current;
  });
  return c.json({ ok: true, id, egress: egressView(cfg, id) });
});

adminRouter.post("/providers/:id/key-strategy", async (c) => {
  const id = normalizeProviderId(c.req.param("id"));
  const parsed = await readBodyStrict(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as { strategy?: string };
  const strategy = String(body.strategy || "").trim();
  if (!KEY_STRATEGIES.has(strategy)) {
  return c.json({ error: { message: "Invalid key strategy", type: "validation" } }, 400);
  }
  const cfg = await mutateAdminConfig(c.env, (cfg) => {
  if (!cfg.providerSettings) cfg.providerSettings = {};
  cfg.providerSettings[id] = {
  ...(cfg.providerSettings[id] || {}),
  keyStrategy: strategy as "priority" | "round-robin" | "random" | "least-used",
  };
  });
  return c.json({ ok: true, id, keyStrategy: cfg.providerSettings?.[id]?.keyStrategy ?? "priority" });
});

adminRouter.post("/providers/:id/endpoint", async (c) => {
  const id = normalizeProviderId(c.req.param("id"));
  if (PROVIDER_REGISTRY[id] || SEARCH_PROVIDERS[id]) {
    return c.json(
      { error: { message: "Endpoint override is disabled for built-in providers.", type: "validation" } },
      400,
    );
  }
  const parsed = await readBodyStrict(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as { baseUrl?: string };
  const rawUrl = (body.baseUrl || "").trim();
  if (!rawUrl) {
    return c.json(
      { error: { message: "baseUrl is required for custom providers.", type: "validation" } },
      400,
    );
  }
  const safeUrl = validateSafeOutboundUrl(rawUrl, {
    allowHttp: true,
    allowLocalhost: true,
  });
  if (!safeUrl.ok) {
    return c.json(
      { error: { message: `Invalid baseUrl: ${safeUrl.reason}`, type: "validation" } },
      400,
    );
  }
  const existing = await getAdminConfig(c.env);
  if (!existing.customProviders?.[id]) {
    return c.json({ error: { message: `Custom provider "${id}" not found.`, type: "not_found" } }, 404);
  }
  await mutateAdminConfig(c.env, (cfg) => {
    if (cfg.customProviders?.[id]) {
      cfg.customProviders[id] = { ...cfg.customProviders[id], baseUrl: rawUrl };
    }
    if (cfg.providerBaseUrls?.[id]) delete cfg.providerBaseUrls[id];
  });
  return c.json({
    ok: true,
    id,
    baseUrl: rawUrl,
    hasCustomEndpoint: false,
  });
});

adminRouter.delete("/providers/:id/endpoint", async (c) => {
  const id = normalizeProviderId(c.req.param("id"));
  return c.json(
    { error: { message: `Endpoint override is disabled for "${id}".`, type: "validation" } },
    400,
  );
});

adminRouter.post("/providers/:id/proxy", async (c) => {
  const id = normalizeProviderId(c.req.param("id"));
  const parsed = await readBodyStrict(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as { proxyUrl?: string };
  const rawProxy = (body.proxyUrl || "").trim();
  if (!isValidProxyUrl(rawProxy)) {
    return c.json(
      {
        error: {
          message:
            "Invalid proxy URL. Use an http(s) relay URL, optionally with a {url} placeholder (e.g. https://relay.example.com/?url={url}).",
          type: "validation",
        },
      },
      400
    );
  }
  const cfg = await setProviderProxyUrl(c.env, id, rawProxy);
  return c.json({
    ok: true,
    id,
    proxyUrl: cfg.providerProxyUrls?.[id] || "",
    hasProxy: Boolean(cfg.providerProxyUrls?.[id]),
  });
});

adminRouter.delete("/providers/:id/proxy", async (c) => {
  const id = normalizeProviderId(c.req.param("id"));
  await setProviderProxyUrl(c.env, id, undefined);
  return c.json({ ok: true, id, proxyUrl: "", hasProxy: false });
});

// ---------------------------------------------------------------------------
// Proxy pools — named sets of HTTP/SOCKS5 upstream proxies
// ---------------------------------------------------------------------------

adminRouter.get("/proxy-pools", async (c) => {
  const cfg = await getAdminConfig(c.env);
  return c.json({
    ok: true,
    relayUrl: cfg.gatewaySettings?.proxyRelayUrl || "",
    pools: Object.values(cfg.proxyPools || {}).map((pool) => ({
      ...pool,
      entries: pool.entries.map((entry) => ({
        ...entry,
        url: maskProxyUrl(entry.url),
        hasCredentials: (() => {
          try {
            const parsed = new URL(entry.url);
            return Boolean(parsed.username || parsed.password);
          } catch {
            return false;
          }
        })(),
      })),
    })),
    // `poolId: "none"` is an explicit opt-out, not an assignment: presenting
    // it as one made an "unassigned" provider look assigned again (P2-23).
    assignments: Object.fromEntries(
      Object.entries(cfg.proxyAssignments || {}).filter(([, a]) => a && a.poolId && a.poolId !== "none"),
    ),
  });
});

interface ProxyPoolBody {
  name?: string;
  enabled?: boolean;
  entries?: Array<{ id?: string; url?: string; label?: string; enabled?: boolean }>;
  /** Relay for this pool only; `""` clears it (falls back to the global one). */
  relayUrl?: string;
}

function parseProxyPoolBody(body: ProxyPoolBody): { error?: string; pool?: Parameters<typeof upsertProxyPool>[1] } {
  const name = (body.name || "").trim();
  if (!name) return { error: "Pool name is required." };
  const entries = Array.isArray(body.entries) ? body.entries : [];
  for (const entry of entries) {
    const url = (entry?.url || "").trim();
    if (!url) continue;
    if (!isValidUpstreamProxyUrl(url)) {
      return {
        error: `Invalid proxy URL "${url}". Use http://, https://, socks5:// or socks5h:// (credentials allowed).`,
      };
    }
  }
  const relayUrl = typeof body.relayUrl === "string" ? body.relayUrl.trim() : undefined;
  if (relayUrl && !isValidProxyUrl(relayUrl)) {
    return {
      error: `Invalid relay URL "${relayUrl}". Use http(s)://… or a template with {url}, e.g. https://relay.example.com/?url={url}.`,
    };
  }
  return {
    pool: {
      name,
      enabled: body.enabled,
      relayUrl,
      entries: entries
        .map((entry) => ({
          id: entry.id,
          url: (entry.url || "").trim(),
          label: entry.label,
          enabled: entry.enabled,
        }))
        .filter((entry) => entry.url),
    },
  };
}

adminRouter.post("/proxy-pools", async (c) => {
  const parsed = await readBodyStrict(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as ProxyPoolBody;
  const poolInput = parseProxyPoolBody(body);
  if (!poolInput.pool) {
    return c.json({ error: { message: poolInput.error, type: "validation" } }, 400);
  }
  const pool = await upsertProxyPool(c.env, poolInput.pool);
  return c.json({ ok: true, pool });
});

adminRouter.put("/proxy-pools/:id", async (c) => {
  const id = c.req.param("id");
  const cfg = await getAdminConfig(c.env);
  if (!cfg.proxyPools?.[id]) {
    return c.json({ error: { message: "Proxy pool not found", type: "not_found" } }, 404);
  }
  const parsed = await readBodyStrict(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as ProxyPoolBody;
  const poolInput = parseProxyPoolBody(body);
  if (!poolInput.pool) {
    return c.json({ error: { message: poolInput.error, type: "validation" } }, 400);
  }
  // P2-22: the edit form resends saved entries it did not touch with their
  // empty/stale URL (the stored one is masked). Fill those from the stored
  // pool by id, so an untouched field keeps the working proxy and a cleared
  // field can never wipe it.
  const storedById = new Map((cfg.proxyPools[id]?.entries || []).map((entry) => [entry.id, entry]));
  const touched = new Set<string>();
  const entries: Array<{ id?: string; url?: string; label?: string; enabled?: boolean }> = (poolInput.pool.entries ?? []).map((entry) => {
    if (entry.id) touched.add(entry.id);
    const submitted = (entry.url || "").trim();
    const stored = entry.id ? storedById.get(entry.id) : undefined;
    if (stored && (!submitted || /\*\*\*|%2A%2A%2A|••••/i.test(submitted))) return { ...entry, url: stored.url };
    return entry;
  });
  // An untouched row whose empty URL was dropped by the parser is still part
  // of the pool: a save that only renames the pool must not delete proxies.
  for (const [entryId, stored] of storedById) {
    if (!touched.has(entryId)) entries.push(stored);
  }
  const pool = await upsertProxyPool(c.env, { ...poolInput.pool, entries, id });
  return c.json({ ok: true, pool });
});

adminRouter.delete("/proxy-pools/:id", async (c) => {
  const id = c.req.param("id");
  const removed = await deleteProxyPool(c.env, id);
  if (!removed) {
    return c.json({ error: { message: "Proxy pool not found", type: "not_found" } }, 404);
  }
  return c.json({ ok: true, id });
});

adminRouter.post("/proxy-pools/:id/toggle", async (c) => {
  const id = c.req.param("id");
  const parsed = await readBodyStrict(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as { enabled?: boolean };
  const cfg = await getAdminConfig(c.env);
  const existing = cfg.proxyPools?.[id];
  if (!existing) {
    return c.json({ error: { message: "Proxy pool not found", type: "not_found" } }, 404);
  }
  const pool = await upsertProxyPool(c.env, {
    id,
    name: existing.name,
    enabled: typeof body.enabled === "boolean" ? body.enabled : existing.enabled === false,
    entries: existing.entries,
    // Rebuilt pools must keep every field (a toggle once dropped data).
    relayUrl: existing.relayUrl,
  });
  return c.json({ ok: true, pool });
});

adminRouter.post("/proxy-pools/:id/probe", async (c) => {
  const id = c.req.param("id");
  const parsed = await readBodyStrict(c, { allowEmpty: true });
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as { entryId?: string };
  const cfg = await getAdminConfig(c.env);
  const pool = cfg.proxyPools?.[id];
  if (!pool) {
    return c.json({ error: { message: "Proxy pool not found", type: "not_found" } }, 404);
  }
  const requestedEntryId = typeof body.entryId === "string" ? body.entryId.trim() : "";
  const explicitEntry = requestedEntryId
    ? (pool.entries || []).find((item) => item.id === requestedEntryId)
    : undefined;
  // An explicit `entryId` must match: falling back to "first enabled entry"
  // used to probe a different proxy and report its result under the id.
  if (requestedEntryId && !explicitEntry) {
    return c.json(
      { error: { message: `Proxy entry "${requestedEntryId}" not found in pool "${id}"`, type: "not_found", code: "entry_not_found" } },
      404,
    );
  }
  const entry = explicitEntry || (pool.entries || []).find((item) => item.enabled !== false && item.url);
  if (!entry) {
    return c.json({ error: { message: "No proxy entry to test", type: "validation" } }, 400);
  }
  const relayUrl = pool.relayUrl || cfg.gatewaySettings?.proxyRelayUrl || cfg.providerProxyUrls?.["gemini"] || "";
  const controlUrl = relayControlUrl(relayUrl, "/probe");
  if (!controlUrl) {
    return c.json(
      {
        ok: true,
        okProbe: false,
        error: "Configure the global Proxy Relay URL first (Deploy Relay → Node relay).",
      },
      200
    );
  }
  const started = Date.now();
  try {
    const res = await fetch(controlUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [RELAY_PROXY_HEADER]: encodeRelayProxy(entry.url),
      },
      body: JSON.stringify({ url: "https://api.ipify.org?format=json" }),
      signal: AbortSignal.timeout(20000),
    });
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      ip?: string;
      latencyMs?: number;
      error?: { message?: string } | string;
    };
    const errorMessage =
      typeof data.error === "string" ? data.error : data.error?.message || (!res.ok ? `Relay HTTP ${res.status}` : "");
    return c.json({
      ok: true,
      okProbe: res.ok && data.ok !== false,
      status: res.status,
      ip: data.ip,
      latencyMs: data.latencyMs ?? Date.now() - started,
      entryId: entry.id,
      error: errorMessage || undefined,
    });
  } catch (err) {
    return c.json({
      ok: true,
      okProbe: false,
      entryId: entry.id,
      latencyMs: Date.now() - started,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

adminRouter.post("/providers/:id/proxy-assignment", async (c) => {
  const id = normalizeProviderId(c.req.param("id"));
  const parsed = await readBodyStrict(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as {
    poolId?: string;
    strategy?: ProxyStrategy;
  };
  const poolId = (body.poolId || "").trim();
  const cfg = await getAdminConfig(c.env);
  if (poolId && poolId !== "none" && !cfg.proxyPools?.[poolId]) {
    return c.json({ error: { message: "Proxy pool not found", type: "not_found" } }, 404);
  }
  const updated = await setProviderProxyAssignment(c.env, id, {
    poolId,
    strategy: body.strategy,
  });
  return c.json({ ok: true, id, assignment: updated.proxyAssignments?.[id] || null });
});

adminRouter.post("/proxy-relay", async (c) => {
  const parsed = await readBodyStrict(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as { relayUrl?: string };
  const relayUrl = (body.relayUrl || "").trim();
  if (relayUrl && !isValidProxyUrl(relayUrl)) {
    return c.json(
      {
        error: {
          message:
            "Invalid relay URL. Use the Node relay endpoint, e.g. https://relay.example.com/?url={url}",
          type: "validation",
        },
      },
      400
    );
  }
  const cfg = await setProxyRelayUrl(c.env, relayUrl);
  return c.json({ ok: true, relayUrl: cfg.gatewaySettings?.proxyRelayUrl || "" });
});

/**
 * After a config write that changes compiled rows/lists, this isolate's route
 * and list caches (60 s) would keep serving the old state — a just-added model
 * stays 404 and `/v1/models` hides it for up to a minute.
 */
async function bustModelCaches() {
  try {
    const { resetRouteCaches } = await import("@/models/routeCache");
    resetRouteCaches();
  } catch {
    // best effort
  }
}

/** Compiles a provider and reports the outcome instead of `void`-ing errors. */
async function compileProvider(
  env: any,
  cfg: any,
  providerId: string,
  options: {
    useDict?: boolean;
    reclassify?: boolean;
    forceDict?: boolean;
    overrideFor?: (modelId: string) => { kind?: number; caps?: number; ctx?: number } | undefined;
  } = {},
): Promise<{ ok: boolean; routes?: number; lists?: number; error?: string }> {
  try {
    takeLastModelSyncError();
    const result = await compileProviderModels(env, cfg, providerId, options);
    await bustModelCaches();
    if (!result) {
      // `null` means "nothing to compile" (empty provider) or "the compile
      // failed" — the second case carries the caught error (P1-S7/S8).
      const error = takeLastModelSyncError();
      if (error) return { ok: false, error };
      return { ok: true, routes: 0, lists: 0 };
    }
    return { ok: true, routes: result.routesWritten, lists: result.listsWritten.length };
  } catch (err) {
    console.error("[admin] compileProviderModels failed:", err);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Removes compiled rows and reports the outcome instead of `void`-ing errors. */
async function removeCompiled(env: any, targets: any[]): Promise<{ ok: boolean; error?: string }> {
  try {
    await removeCompiledModels(env, targets);
    await bustModelCaches();
    return { ok: true };
  } catch (err) {
    console.error("[admin] removeCompiledModels failed:", err);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** A readBody outcome: either the parsed object or the 400 to answer with. */
type BodyResult = { ok: true; body: Record<string, any> } | { ok: false; response: Response };

function invalidBody(kind: "invalid_json" | "not_object" | "empty"): Response {
  const message =
    kind === "empty"
      ? "A JSON body is required for this request."
      : kind === "not_object"
        ? "The request body must be a JSON object."
        : "The request body is not valid JSON.";
  return Response.json({ error: { message, type: "validation", code: "invalid_body" } }, { status: 400 });
}

/**
 * Parses a JSON body, never throwing. State-changing endpoints must use this
 * and answer `400` on `{ ok: false }`: an aborted or truncated request used to
 * be read as `{}`, which on e.g. `DELETE /providers/:id/keys` degraded into
 * "delete every key". `allowEmpty` keeps the historical `{}` for endpoints
 * whose body is genuinely optional (a bare toggle POST).
 */
async function readBodyStrict(c: any, options: { allowEmpty?: boolean } = {}): Promise<BodyResult> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    if (options.allowEmpty) {
      const text = await c.req.text().catch(() => "");
      if (!String(text || "").trim()) return { ok: true, body: {} };
    }
    return { ok: false, response: invalidBody("invalid_json") };
  }
  if (raw === null || raw === undefined || raw === "") {
    return options.allowEmpty
      ? { ok: true, body: {} }
      : { ok: false, response: invalidBody("empty") };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, response: invalidBody("not_object") };
  }
  return { ok: true, body: raw as Record<string, any> };
}

/** Legacy permissive reader for endpoints whose body is entirely optional. */
async function readBody(c: any): Promise<Record<string, any>> {
  const parsed = await readBodyStrict(c, { allowEmpty: true });
  return parsed.ok ? parsed.body : {};
}

/**
 * Budget / rate fields posted on a virtual key.
 *
 * A stored non-positive budget used to brick the key (`checkBudget` treated
 * any truthy limit as active and `spent >= -5` is always true → 402 forever).
 * Values are validated here as well as clamped in `checkBudget`. `null` /
 * `undefined` / `""` clear the field (meaning "no limit").
 */
interface VirtualKeyLimits {
  rpmLimit?: number;
  dailyBudgetUsd?: number;
  monthlyBudgetUsd?: number;
}

function parseVirtualKeyLimits(
  body: Record<string, any>,
): { ok: true; limits: VirtualKeyLimits } | { ok: false; message: string } {
  const limits: VirtualKeyLimits = {};
  if (body.rpmLimit !== undefined) {
    const raw = body.rpmLimit;
    if (raw !== null && raw !== "") {
      if (typeof raw !== "number" || !Number.isInteger(raw) || raw <= 0) {
        return { ok: false, message: "rpmLimit must be a positive integer (leave it empty for no limit)." };
      }
      limits.rpmLimit = raw;
    } else {
      limits.rpmLimit = undefined;
    }
  }
  for (const field of ["dailyBudgetUsd", "monthlyBudgetUsd"] as const) {
    if (body[field] === undefined) continue;
    const raw = body[field];
    if (raw !== null && raw !== "") {
      // `0` is rejected, not stored: the dashboard renders a `$0` limit and
      // `checkBudget` would block the key forever, while "no limit" is `null`.
      // Negative / non-finite values are rejected too (they used to brick a
      // key: `spent >= -5` is true on the first usage row).
      if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
        return {
          ok: false,
          message: `${field} must be a positive number of USD, or empty/null for no limit (0 is not allowed).`,
        };
      }
      limits[field] = raw;
    } else {
      limits[field] = undefined;
    }
  }
  return { ok: true, limits };
}

adminRouter.post("/providers", async (c) => {
  const parsed = await readBodyStrict(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as Partial<CustomProvider> & { overwrite?: boolean };
  const name = body.name?.trim();
  const baseUrl = body.baseUrl?.trim();
  if (!name || !baseUrl) {
    return c.json({ error: { message: "name and baseUrl are required", type: "validation" } }, 400);
  }
  if (!/^https?:\/\/[^\s]+$/i.test(baseUrl)) {
    return c.json({ error: { message: "baseUrl must be an http:// or https:// URL.", type: "validation" } }, 400);
  }
  const safeBaseUrl = validateSafeOutboundUrl(baseUrl, { allowHttp: true, allowLocalhost: true });
  if (!safeBaseUrl.ok) {
    return c.json(
      { error: { message: `Invalid baseUrl: ${safeBaseUrl.reason}`, type: "validation" } },
      400,
    );
  }
  if (body.protocol !== undefined && body.protocol !== "openai" && body.protocol !== "anthropic") {
    return c.json({ error: { message: 'protocol must be "openai" or "anthropic".', type: "validation" } }, 400);
  }
  for (const field of ["costPerMillionInput", "costPerMillionOutput"] as const) {
    const value = body[field];
    if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value < 0)) {
      return c.json(
        { error: { message: `${field} must be a finite, non-negative number.`, type: "validation" } },
        400,
      );
    }
  }
  if (body.models !== undefined && (!Array.isArray(body.models) || body.models.some((m) => typeof m !== "string"))) {
    return c.json({ error: { message: "models must be an array of model ids.", type: "validation" } }, 400);
  }
  if (body.apiKeys !== undefined && (!Array.isArray(body.apiKeys) || body.apiKeys.some((k) => typeof k !== "string"))) {
    return c.json({ error: { message: "apiKeys must be an array of strings.", type: "validation" } }, 400);
  }
  const rawId = body.id?.trim() ? slugifyProviderId(body.id.trim()) : slugifyProviderId(name);
  const id = normalizeProviderId(rawId);
  const apiKeys = (body.apiKeys || []).map((k) => k.trim()).filter(Boolean);

  if (PROVIDER_REGISTRY[id]) {
    if (apiKeys.length) {
      await appendProviderKeys(c.env, id, apiKeys);
    }
    const cfg = await mutateAdminConfig(c.env, (cfg) => {
      if (body.models && Array.isArray(body.models)) {
        const staticCatalog = new Set([
          ...(getStaticCatalog(id) || []),
          ...(PROVIDER_REGISTRY[id]?.models || []),
        ]);
        const genuinelyNew = body.models.map((m) => m.trim()).filter((m) => m && !staticCatalog.has(m));
        if (genuinelyNew.length > 0) {
          cfg.customModels[id] = Array.from(new Set([...(cfg.customModels[id] || []), ...genuinelyNew]));
        }
      }
      if (baseUrl && baseUrl !== PROVIDER_REGISTRY[id].baseUrl) {
        if (!cfg.providerBaseUrls) cfg.providerBaseUrls = {};
        cfg.providerBaseUrls[id] = baseUrl;
      }
      if (cfg.customProviders[id]) delete cfg.customProviders[id];
      if (cfg.customProviders[rawId]) delete cfg.customProviders[rawId];
    });
    return c.json({
      ok: true,
      id,
      mergedIntoBuiltin: true,
      message: `Provider "${id}" already exists natively. Credentials and settings were merged without duplication.`,
      provider: {
        id,
        name: PROVIDER_REGISTRY[id].name,
        baseUrl: cfg.providerBaseUrls?.[id] || PROVIDER_REGISTRY[id].baseUrl,
        apiKeys: apiKeys.map(maskSecret),
        models: [
          ...(PROVIDER_REGISTRY[id].models && PROVIDER_REGISTRY[id].models.length > 0
            ? PROVIDER_REGISTRY[id].models
            : getStaticCatalog(id) || []),
          ...(cfg.customModels[id] || []),
        ],
      },
    });
  }

  // P1-S3: creating over an existing custom provider (e.g. two names that
  // slugify to the same id) used to replace its models/settings silently. The
  // client sends `overwrite: true` after confirmation; anything else is 409.
  {
    const current = await getAdminConfig(c.env);
    if (current.customProviders?.[id] && body.overwrite !== true) {
      return c.json(
        {
          ok: false,
          error: {
            message: `A provider with id "${id}" already exists. Confirm to overwrite it.`,
            type: "conflict",
            code: "provider_exists",
            id,
          },
        },
        409,
      );
    }
  }

  const cfg = await mutateAdminConfig(c.env, (cfg) => {
    cfg.customProviders[id] = {
      id,
      name,
      baseUrl,
      apiKeys,
      protocol: body.protocol || "openai",
      models: body.models || [],
      freeTier: body.freeTier ?? false,
      costPerMillionInput: body.costPerMillionInput ?? 0,
      costPerMillionOutput: body.costPerMillionOutput ?? 0,
      supportsStreaming: body.supportsStreaming ?? true,
      supportsTools: body.supportsTools ?? false,
      supportsVision: body.supportsVision ?? false,
      ...(body.iconUrl?.trim() ? { iconUrl: body.iconUrl.trim() } : {}),
    };
  });
  if (apiKeys.length) await appendProviderKeys(c.env, id, apiKeys);

  // Best-effort logo discovery: fetch the provider's favicon/logo once so the
  // UI shows the real brand instead of initials. Failures never block creation.
  let iconUpdatedAt: number | undefined;
  try {
    const iconResult = await discoverAndStoreProviderIcon(c.env, id, {
      iconUrl: body.iconUrl?.trim() || "",
      baseUrl,
    });
    if (iconResult.ok && iconResult.updatedAt) {
      iconUpdatedAt = iconResult.updatedAt;
      await mutateAdminConfig(c.env, (mut) => {
        const created = mut.customProviders[id];
        if (created) created.iconUpdatedAt = iconResult.updatedAt;
      });
    }
  } catch {
    // Ignore icon errors — the provider is already saved.
  }

  // P1-A7: a custom provider is not in the built-in price table, so its stored
  // prices are what `estimateCost` charges. Without them every request it serves
  // records $0 and budgets never trip: say so explicitly instead of failing.
  const pricingWarning =
    (cfg.customProviders[id]?.costPerMillionInput ?? 0) === 0 &&
    (cfg.customProviders[id]?.costPerMillionOutput ?? 0) === 0;

  return c.json({
    ok: true,
    id,
    pricingWarning,
    ...(pricingWarning
      ? {
          message:
            `Provider "${id}" was saved with no price (costPerMillionInput/Output = 0): its usage records $0 and ` +
            `USD budgets will not trip. Set its per-million prices to enable cost tracking.`,
        }
      : {}),
    provider: { ...cfg.customProviders[id], apiKeys: apiKeys.map(maskSecret), iconUpdatedAt },
  });
});

adminRouter.post("/providers/:id/icon", async (c) => {
  const id = normalizeProviderId(c.req.param("id"));
  const parsed = await readBodyStrict(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as { iconUrl?: string };
  const cfg = await getAdminConfig(c.env);
  const custom = cfg.customProviders[id];
  const explicitIconUrl = body.iconUrl?.trim() || custom?.iconUrl?.trim() || "";
  const baseUrl =
    cfg.providerBaseUrls?.[id] ||
    custom?.baseUrl ||
    PROVIDER_REGISTRY[id]?.baseUrl ||
    (isSearchProviderId(id) ? getSearchProviderBaseUrl(c.env, cfg, id) : "");

  if (!explicitIconUrl && !baseUrl) {
    return c.json(
      { ok: false, error: "Provider has no base URL to discover an icon from" },
      400
    );
  }

  const result = await discoverAndStoreProviderIcon(c.env, id, {
    iconUrl: explicitIconUrl,
    baseUrl,
  });
  if (!result.ok) {
    return c.json({ ok: false, error: result.error }, 422);
  }

  if (custom || explicitIconUrl) {
    await mutateAdminConfig(c.env, (mut) => {
      const cp = mut.customProviders[id];
      if (!cp) return;
      cp.iconUpdatedAt = result.updatedAt;
      if (explicitIconUrl) cp.iconUrl = explicitIconUrl;
    });
  }

  return c.json({
    ok: true,
    id,
    iconUpdatedAt: result.updatedAt,
    source: result.source,
    contentType: result.contentType,
  });
});

adminRouter.delete("/providers/:id/icon", async (c) => {
  const id = normalizeProviderId(c.req.param("id"));
  await removeStoredProviderIcon(c.env, id);
  await mutateAdminConfig(c.env, (mut) => {
    const cp = mut.customProviders[id];
    if (!cp) return;
    delete cp.iconUpdatedAt;
    delete cp.iconUrl;
  });
  return c.json({ ok: true, id });
});

adminRouter.delete("/providers/:id", async (c) => {
  const id = normalizeProviderId(c.req.param("id"));
  const current = await getAdminConfig(c.env);
  const existing = current.customProviders[id];
  if (!existing) return c.json({ error: { message: "Provider not found", type: "not_found" } }, 404);

  // P1-S4: remove everything keyed by this provider, not only the definition:
  // compiled routes (the read path resolves `model:route:*` directly), toggles,
  // added/removed models, proxy wiring. Otherwise a re-created provider
  // inherits the old state and its models stay callable until a full sync.
  const targets = routeTargetsFor(current, id).allModels.map((modelId) => ({ providerId: id, modelId }));
  const compiled = await removeCompiled(c.env, targets);
  const cfg = await mutateAdminConfig(c.env, (cfg) => {
    delete cfg.customProviders[id];
    delete cfg.providerStates[id];
    delete cfg.providerSettings?.[id];
    delete cfg.customModels[id];
    delete cfg.removedModels[id];
    delete cfg.providerBaseUrls?.[id];
    delete cfg.providerProxyUrls?.[id];
    delete cfg.proxyAssignments?.[id];
    const prefix = `${id}/`;
    for (const key of Object.keys(cfg.modelStates || {})) {
      if (key.startsWith(prefix)) delete cfg.modelStates[key];
    }
  });
  await removeProviderKeys(c.env, id, await getCustomProviderKeys(c.env, id));
  return c.json({ ok: true, id, customProviders: cfg.customProviders, compiled });
});

adminRouter.post("/providers/:id/keys", async (c) => {
  const id = normalizeProviderId(c.req.param("id"));
  const parsed = await readBodyStrict(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as {
    keys?: string[];
    credentials?: Array<{
      apiKey?: string;
      name?: string;
      priority?: number;
      enabled?: boolean;
      proxyPoolId?: string;
    }>;
  };
  const credentials = (body.credentials || []).map((item) => ({
    apiKey: item.apiKey?.trim() || "",
    ...(typeof item.name === "string" && item.name.trim() ? { name: item.name.trim() } : {}),
    ...(typeof item.priority === "number" && Number.isFinite(item.priority) ? { priority: item.priority } : {}),
    ...(typeof item.enabled === "boolean" ? { enabled: item.enabled } : {}),
    ...(typeof item.proxyPoolId === "string" ? { proxyPoolId: item.proxyPoolId.trim() } : {}),
  }));
  credentials.push(...(body.keys || []).map((apiKey) => ({ apiKey: apiKey.trim() })));
  const merged = await appendProviderCredentials(
    c.env,
    id,
    credentials.filter((item) => item.apiKey)
  );
  return c.json({
    ok: true,
    id,
    keyCount: merged.length,
    count: merged.length,
    keys: merged.map((item) => ({ key: maskSecret(item.apiKey) })),
    credentials: merged.map((item, idx) => ({
      id: item.id || `idx_${idx}`,
      index: idx,
      name: item.name || `Key #${idx + 1}`,
      maskedKey: maskSecret(item.apiKey),
      priority: item.priority ?? idx + 1,
      enabled: item.enabled !== false,
      createdAt: item.createdAt,
      ...(item.proxyPoolId ? { proxyPoolId: item.proxyPoolId } : {}),
    })),
  });
});

adminRouter.patch("/providers/:id/keys", async (c) => {
  const id = normalizeProviderId(c.req.param("id"));
  const parsed = await readBodyStrict(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as {
    id?: string;
    index?: number;
    name?: string;
    priority?: number;
    enabled?: boolean;
    apiKey?: string;
    proxyPoolId?: string;
    disabledReason?: string;
    reorder?: Array<{ id?: string; index?: number; priority: number }>;
  };

  let updated: Awaited<ReturnType<typeof getStoredProviderCredentials>> | null = null;
  if (Array.isArray(body.reorder) && body.reorder.length > 0) {
    updated = await reorderProviderCredentials(c.env, id, body.reorder);
  } else {
    updated = await updateProviderCredential(
      c.env,
      id,
      { id: body.id, index: body.index },
      {
        name: body.name,
        priority: body.priority,
        enabled: body.enabled,
        apiKey: body.apiKey,
        proxyPoolId: body.proxyPoolId,
        disabledReason: body.disabledReason,
      }
    );
  }

  if (!updated) {
    return c.json({ error: { message: "Credential not found", type: "not_found" } }, 404);
  }

  return c.json({
    ok: true,
    id,
    keyCount: updated.length,
    credentials: updated.map((item, idx) => ({
      id: item.id || `idx_${idx}`,
      index: idx,
      name: item.name || `Key #${idx + 1}`,
      maskedKey: maskSecret(item.apiKey),
      priority: item.priority ?? idx + 1,
      enabled: item.enabled !== false,
      createdAt: item.createdAt,
      ...(item.disabledReason ? { disabledReason: item.disabledReason } : {}),
      ...(item.disabledAt ? { disabledAt: item.disabledAt } : {}),
      ...(item.proxyPoolId ? { proxyPoolId: item.proxyPoolId } : {}),
    })),
  });
});

adminRouter.post("/providers/:id/validate", async (c) => {
  const id = normalizeProviderId(c.req.param("id"));
  const parsed = await readBodyStrict(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as {
    apiKey?: string;
    baseUrl?: string;
    model?: string;
    proxyUrl?: string;
    proxyPoolId?: string;
  };
  const apiKey = body.apiKey?.trim() || "";
  if (isSearchProviderId(id)) {
    const result = await validateSearchProviderKey(id, apiKey, c.env);
    return c.json({ ok: true, ...result });
  }
  if (!apiKey && id !== "cloudflare-ai" && id !== "pollinations") {
    return c.json({ ok: true, valid: false, error: "API key is required" });
  }

  const cfg = await getAdminConfig(c.env);
  const prov = cfg.customProviders[id] || PROVIDER_REGISTRY[id];
  const baseUrl =
    body.baseUrl?.trim() ||
    cfg.providerBaseUrls?.[id] ||
    prov?.baseUrl ||
    "";
  const proxyFromPool = resolveRequestProxy(cfg, id, { proxyPoolId: body.proxyPoolId });
  const proxyUrl = body.proxyUrl?.trim() || proxyFromPool.relayUrl || cfg.providerProxyUrls?.[id] || "";
  const upstreamProxyUrl = body.proxyUrl?.trim() ? undefined : proxyFromPool.upstreamProxyUrl;
  const authType: string =
    (prov && "authType" in prov && typeof (prov as any).authType === "string"
      ? (prov as any).authType
      : undefined) || "bearer";
  const headerName: string =
    prov && "headerName" in prov && typeof (prov as any).headerName === "string"
      ? (prov as any).headerName
      : "api-key";
  const protocol = (prov as any)?.protocol;

  // OpenRouter /models is public; validate against /api/v1/key instead.
  if (id === "openrouter") {
    try {
      const res = await fetch("https://openrouter.ai/api/v1/key", {
        headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
        signal: AbortSignal.timeout(8000),
      });
      return c.json({
        ok: true,
        valid: res.ok,
        error: res.ok ? null : `OpenRouter rejected key (HTTP ${res.status})`,
      });
    } catch (err: unknown) {
      return c.json({
        ok: true,
        valid: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Providers with dedicated authenticated validation endpoints (where /models may be public)
  const dedicatedValidateMap: Record<string, string> = {
    ollama: "https://ollama.com/api/usage",
  };
  if (dedicatedValidateMap[id]) {
    try {
      const res = await fetch(dedicatedValidateMap[id], {
        headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
        signal: AbortSignal.timeout(8000),
      });
      return c.json({
        ok: true,
        valid: res.ok,
        error: res.ok ? null : `${id} rejected key (HTTP ${res.status})`,
      });
    } catch (err: unknown) {
      return c.json({
        ok: true,
        valid: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Pollinations /models is public; validate it via direct inference instead.
  if (id !== "pollinations") {
    // A rate limit is not an invalid key: say so instead of "rejected key".
    try {
      const modelsUrl = buildModelsUrl(baseUrl);
      // Anthropic-protocol custom providers use the `x-api-key` header.
      const headers: Record<string, string> =
        authType === "bearer" && protocol !== "anthropic"
          ? { Authorization: `Bearer ${apiKey}`, Accept: "application/json" }
          : { [headerName]: apiKey, Accept: "application/json", "anthropic-version": "2023-06-01" };
      const res = modelsUrl ? await fetch(modelsUrl, { headers, signal: AbortSignal.timeout(8000) }) : null;
      if (res?.status === 429) {
        await res.body?.cancel().catch(() => {});
        return c.json({
          ok: true,
          valid: null,
          rateLimited: true,
          error: `Provider ${id} rate-limited the validation request (HTTP 429). The key may still be valid; retry later.`,
        });
      }
      if (res?.body) await res.body.cancel().catch(() => {});
    } catch {
      // Network errors fall through to discovery / the model test.
    }
    const discovery = await discoverModels(id, {
      apiKey,
      baseUrl,
      authType,
      headerName,
      protocol,
      env: c.env,
      proxyUrl,
      upstreamProxyUrl,
    });

    if (discovery.source === "upstream") {
      return c.json({ ok: true, valid: true, modelsCount: discovery.models.length });
    }
    if (discovery.error && /\b429\b/.test(discovery.error)) {
      return c.json({
        ok: true,
        valid: null,
        rateLimited: true,
        error: `Provider ${id} rate-limited the validation request (${discovery.error}). The key may still be valid; retry later.`,
      });
    }
    if (discovery.error && /\b(400|401|403)\b/.test(discovery.error)) {
      return c.json({ ok: true, valid: false, error: discovery.error });
    }
  }

  // The fallback probe is a chat completion test: pick a chat model first so a
  // catalog that starts with an embedding/rerank id does not test the wrong
  // endpoint and report a valid key as invalid.
  const isChatCandidate = (providerId: string, model: string): boolean => {
    const key = `${providerId}/${model}`;
    const state = cfg.modelStates?.[key];
    if (state?.enabled === false) return false;
    return !/(embed|rerank|bge|whisper|tts|flux|stable-diffusion|guard)/i.test(model);
  };
  const chatCandidate = (list: string[] | undefined): string | undefined =>
    (list || []).find((model) => isChatCandidate(id, model));
  const fallbackModel =
    body.model?.trim() ||
    chatCandidate(prov?.models) ||
    chatCandidate(getStaticCatalog(id)) ||
    chatCandidate(cfg.customModels?.[id]) ||
    prov?.models?.[0] ||
    getStaticCatalog(id)?.[0] ||
    cfg.customModels?.[id]?.[0] ||
    "gpt-4o-mini";
  const testRes = await executeDirectProviderTest(
    c.env,
    id,
    apiKey,
    fallbackModel,
    12000,
    baseUrl,
    proxyUrl,
    upstreamProxyUrl,
  );
  if (testRes.status === 429) {
    // "Rate limited" is not "invalid key" (the dashboard showed "invalid key").
    return c.json({
      ok: true,
      valid: null,
      rateLimited: true,
      error: `Provider ${id} rate-limited the validation request (HTTP 429; model ${fallbackModel}). The key may still be valid; retry later.`,
    });
  }
  const valid = testRes.success;
  return c.json({
    ok: true,
    valid,
    error: valid ? null : testRes.error || `Validation failed (HTTP ${testRes.status})`,
  });
});

adminRouter.delete("/providers/:id/keys", async (c) => {
  const id = normalizeProviderId(c.req.param("id"));
  // P1-S2: an empty/truncated body used to read as `{}` and delete EVERY
  // credential. Bulk deletion now needs an explicit `{"all": true}`; anything
  // else must name an index or the keys to remove.
  const parsed = await readBodyStrict(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as { keys?: unknown; index?: unknown; all?: unknown };
  const keys = Array.isArray(body.keys) ? body.keys.filter((k): k is string => typeof k === "string" && Boolean(k.trim())) : [];
  if (body.all === true) {
    await setStoredProviderCredentials(c.env, id, []);
    return c.json({ ok: true, id, keyCount: 0, count: 0, keys: [] as string[] });
  }
  let remaining: string[];
  // Stored credentials, read once for the range checks below.
  const storedBefore = await getStoredProviderCredentials(c.env, id);
  if (typeof body.index === "number" && Number.isInteger(body.index) && body.index >= 0) {
    // An out-of-range index is a 404, not an `ok: true` no-op.
    const existing = storedBefore;
    if (body.index >= existing.length) {
      return c.json(
        {
          error: {
            message: `Key index ${body.index} is out of range (provider "${id}" has ${existing.length} key${existing.length === 1 ? "" : "s"}).`,
            type: "not_found",
            code: "key_not_found",
          },
        },
        404,
      );
    }
    remaining = await removeProviderKeyByIndex(c.env, id, body.index);
  } else if (keys.length > 0) {
    // Keys that match nothing must not be answered with `ok: true` either.
    const existing = new Set(storedBefore.map((item) => item.apiKey));
    const missing = keys.filter((key) => !existing.has(key));
    if (missing.length === keys.length) {
      return c.json(
        {
          error: {
            message: `None of the supplied keys belongs to provider "${id}".`,
            type: "not_found",
            code: "key_not_found",
          },
        },
        404,
      );
    }
    remaining = await removeProviderKeys(c.env, id, keys);
  } else {
    if (body.keys !== undefined && !Array.isArray(body.keys)) {
      return c.json({ error: { message: "keys must be an array of API keys.", type: "validation" } }, 400);
    }
    return c.json(
      {
        error: {
          message: 'Specify index, keys, or "all": true to delete every key.',
          type: "validation",
          code: "keys_required",
        },
      },
      400,
    );
  }
  return c.json({
    ok: true,
    id,
    keyCount: remaining.length,
    count: remaining.length,
    keys: remaining.map(maskSecret),
  });
});

adminRouter.post("/providers/:id/models", async (c) => {
  const id = normalizeProviderId(c.req.param("id"));
  const parsed = await readBodyStrict(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as { model?: string; models?: string[]; kind?: number; caps?: number };
  const rawModelsToAdd = (body.models && Array.isArray(body.models) ? body.models : [body.model])
    .map((m) => m?.trim())
    .filter((m): m is string => Boolean(m));
  if (rawModelsToAdd.length === 0) {
    return c.json({ error: { message: "Model name is required", type: "validation" } }, 400);
  }

  const builtInSet = new Set([
    ...getStaticCatalog(id),
    ...(PROVIDER_REGISTRY[id]?.models || []),
  ]);
  const addedCustom = rawModelsToAdd.filter((m) => !builtInSet.has(m));
  const rawSet = new Set(rawModelsToAdd);

  const cfg = await mutateAdminConfig(c.env, (draft) => {
    draft.removedModels ??= {};
    if (draft.removedModels[id]) {
      draft.removedModels[id] = draft.removedModels[id].filter((m) => !rawSet.has(m));
    }
    if (addedCustom.length > 0) {
      if (draft.customProviders[id]) {
        const existingSet = new Set(draft.customProviders[id].models);
        for (const m of addedCustom) {
          if (!existingSet.has(m)) {
            existingSet.add(m);
            draft.customProviders[id].models.push(m);
          }
        }
      } else {
        draft.customModels[id] = Array.from(new Set([...(draft.customModels[id] || []), ...addedCustom]));
      }
    }
    for (const m of rawModelsToAdd) {
      draft.modelStates[`${id}/${m}`] = { enabled: true };
    }
  });
  const compiled =
    typeof body.kind === "number" || typeof body.caps === "number"
      ? await compileProvider(c.env, cfg, id, {
          useDict: true,
          overrideFor: (modelId) =>
            rawSet.has(modelId)
              ? {
                  ...(typeof body.kind === "number" ? { kind: body.kind } : {}),
                  ...(typeof body.caps === "number" ? { caps: body.caps } : {}),
                }
              : undefined,
        })
      : await compileProvider(c.env, cfg, id, { useDict: true });
  return c.json({
    ok: true,
    id,
    models: addedCustom,
    ignoredStaticModelsCount: rawModelsToAdd.length - addedCustom.length,
    customModels: cfg.customModels,
    customProviders: cfg.customProviders,
    compiled: compiled ?? { ok: false },
  });
});

adminRouter.post("/providers/:id/fetch-models", async (c) => {
  const id = normalizeProviderId(c.req.param("id"));
  const parsed = await readBodyStrict(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as {
    apiKey?: string;
    baseUrl?: string;
    apply?: boolean;
    proxyUrl?: string;
  };
  const cfg = await getAdminConfig(c.env);
  const prov = cfg.customProviders[id] || PROVIDER_REGISTRY[id];

  let apiKey = body.apiKey?.trim() || "";
  if (!apiKey) {
    apiKey = (await selectActiveCredential(c.env, id)).apiKey;
  }

  const customBaseUrl =
    body.baseUrl?.trim() ||
    cfg.providerBaseUrls?.[id] ||
    undefined;
  const baseUrl = customBaseUrl || prov?.baseUrl || "";
  const authType: string =
    (prov && "authType" in prov && typeof (prov as any).authType === "string"
      ? (prov as any).authType
      : undefined) || "bearer";
  const headerName: string =
    prov && "headerName" in prov && typeof (prov as any).headerName === "string"
      ? (prov as any).headerName
      : "api-key";
  const protocol = (prov as any)?.protocol;
  const proxyUrl = body.proxyUrl?.trim() || cfg.providerProxyUrls?.[id] || "";

  const discovery = await discoverModels(id, {
    apiKey,
    baseUrl,
    authType,
    headerName,
    protocol,
    env: c.env,
    proxyUrl,
  });

  const upstreamModels = Array.from(new Set(discovery.models.map((m) => m.trim()).filter(Boolean)));
  const upstreamFromApi = discovery.source === "upstream";
  const fetchError = discovery.error;
  const shouldApply = body.apply !== false && upstreamFromApi && upstreamModels.length > 0;

  if (shouldApply) {
    const upstreamSet = new Set(upstreamModels);
    const staticCatalog = Array.from(
      new Set([...(PROVIDER_REGISTRY[id]?.models || []), ...(getStaticCatalog(id) || [])])
    );
    const staticSet = new Set(staticCatalog);

    const updatedCfg = await mutateAdminConfig(c.env, (mut) => {
      if (!mut.removedModels) mut.removedModels = {};
      if (!mut.customModels) mut.customModels = {};
      if (!mut.modelStates) mut.modelStates = {};

      if (mut.customProviders[id]) {
        // Custom providers own their list: upstream is authoritative, plus any
        // admin-added model the listing did not return (never silently drop it).
        const adminAdded = (mut.customProviders[id].models || []).filter((m) => !upstreamSet.has(m));
        mut.customProviders[id].models = Array.from(new Set([...upstreamModels, ...adminAdded]));
        delete mut.customModels[id];
        delete mut.removedModels[id];
      } else {
        const obsoleteStatic = staticCatalog.filter((m) => !upstreamSet.has(m));
        // Models the admin removed stay removed until an explicit Add Model,
        // so re-syncing must not resurrect them.
        // `obsoleteStatic` is exactly the static ids upstream no longer lists, so
        // carry the prior list over and append it: removed ids stay removed.
        const nextRemoved = Array.from(new Set([...(mut.removedModels[id] || []), ...obsoleteStatic]));
        if (nextRemoved.length > 0) {
          mut.removedModels[id] = Array.from(new Set(nextRemoved));
        } else {
          delete mut.removedModels[id];
        }

        // Union with the existing custom models: an admin-added model that the
        // upstream listing does not return is kept (it may not be listed yet).
        const extraUpstream = upstreamModels.filter((m) => !staticSet.has(m));
        const merged = Array.from(new Set([...(mut.customModels[id] || []), ...extraUpstream]));
        if (merged.length > 0) {
          mut.customModels[id] = merged;
        } else {
          delete mut.customModels[id];
        }
      }

      const prefix = `${id}/`;
      // P1-S6: only state of models the upstream used to list is obsolete.
      // Admin-added entries (`customModels`) that the listing does not return
      // keep their state — otherwise a sync silently re-enabled a model the
      // admin had disabled.
      const trackedCustom = new Set(mut.customModels[id] || []);
      for (const key of Object.keys(mut.modelStates)) {
        if (key.startsWith(prefix)) {
          const modelName = key.slice(prefix.length);
          if (!upstreamSet.has(modelName) && !trackedCustom.has(modelName)) {
            delete mut.modelStates[key];
          }
        }
      }
    });

    return c.json({
      ok: true,
      id,
      models: upstreamModels,
      upstreamCount: upstreamModels.length,
      hasUpstream: true,
      discoverySupported: discovery.discoverySupported,
      source: discovery.source,
      fetchError: null,
      synced: true,
      activeModels: upstreamModels.filter(
        (m) => updatedCfg.modelStates[`${id}/${m}`]?.enabled !== false
      ),
    });
  }

  const activeCustomModels = cfg.customModels[id] || [];
  const registryModels =
    prov?.models && prov.models.length > 0 ? prov.models : getStaticCatalog(id) || [];
  const removedModels = cfg.removedModels?.[id] || [];

  const allAvailable = Array.from(
    new Set([...upstreamModels, ...registryModels, ...activeCustomModels])
  ).filter((m) => !removedModels.includes(m));

  return c.json({
    ok: true,
    id,
    models: allAvailable,
    upstreamCount: upstreamModels.length,
    hasUpstream: upstreamFromApi,
    discoverySupported: discovery.discoverySupported,
    source: discovery.source,
    fetchError,
    synced: false,
    activeModels: Array.from(new Set([...registryModels, ...activeCustomModels])).filter(
      (m) => !removedModels.includes(m)
    ),
  });
});

/**
 * Test Models budget: a Worker invocation has a 50-subrequest cap and each
 * tested model costs one fetch (plus retries), so a call tests at most this
 * many models and returns the remainder as `skipped`.
 */
const TEST_MODELS_PER_INVOCATION = 40;
/**
 * Cloudflare Workers Free allows 50 outbound subrequests per invocation. Cap
 * outbound fetches below that so retries/key rotation never trip "Too many
 * subrequests by single Worker invocation"; any remaining models are handed
 * back in `skipped` for the next batch.
 */
const MAX_TEST_SUBREQUESTS_PER_INVOCATION = 45;

adminRouter.post("/providers/:id/test-models", async (c) => {
  const id = normalizeProviderId(c.req.param("id"));
  const parsed = await readBodyStrict(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as {
    apiKey?: string;
    baseUrl?: string;
    models?: string[];
  };
  const cfg = await getAdminConfig(c.env);
  const prov = cfg.customProviders[id] || PROVIDER_REGISTRY[id];

  // Same list `enabledTargets` compiles: registry + static catalog + custom
  // models, minus `removedModels` and models disabled via `modelStates`. Using
  // the static catalog is what lets `cloudflare-ai` (empty registry) be tested.
  const discovered = providerModelList(cfg, id);

  // Every model in the batch is tested (no 12-model cap); the result order is
  // "as each model finishes", so a slow model never blocks the badges of the
  // ones after it.
  const requestedModels =
    Array.isArray(body.models) && body.models.length > 0 ? body.models : discovered;

  if (requestedModels.length === 0) {
    return c.json({ ok: false, results: [], message: "No models registered to test" });
  }

  // One Worker invocation may issue ~50 subrequests (upstream fetches); a test
  // is one fetch, plus retries. Test at most 40 per call and tell the caller
  // what is left, so a 485-model provider is walked in ~13 calls instead of
  // dying after the first 50 with fake "other_error" results.
  const targetModels = requestedModels.slice(0, TEST_MODELS_PER_INVOCATION);
  const skipped = requestedModels.slice(targetModels.length);

  const explicitKey = body.apiKey?.trim() || "";
  const providerCredentials = explicitKey
    ? [{ apiKey: explicitKey }]
    : await getProviderCredentials(c.env, id);
  const apiKey = providerCredentials[0]?.apiKey || "";
  if (!apiKey && id !== "cloudflare-ai" && id !== "antigravity" && id !== "pollinations") {
    return c.json({ error: { message: "No API key configured to test this provider", type: "auth" } }, 401);
  }

  const effectiveBaseUrl =
    body.baseUrl?.trim() ||
    cfg.providerBaseUrls?.[id] ||
    prov?.baseUrl;

  const providerTestTimeoutMs =
    id === "antigravity" || id === "gemini" || id === "nvidia" || id === "huggingface"
      ? 30000
      : 12000;

  let subrequestsUsed = 0;
  let rateLimited = false;
  let retryAfterSeconds = 0;
  const allowExtraRetries = targetModels.length <= 10;

  const testOne = async (model: string) => {
    let usableCredentials = providerCredentials;
    let result: Awaited<ReturnType<typeof executeDirectProviderTest>> | undefined;
    let limitedKey = "";
    for (let keyIndex = 0; keyIndex < Math.max(usableCredentials.length, 1); keyIndex++) {
      const currentKey = usableCredentials[keyIndex]?.apiKey || apiKey;
      subrequestsUsed += 1;
      result = await executeDirectProviderTest(
        c.env,
        id,
        currentKey,
        model,
        providerTestTimeoutMs,
        effectiveBaseUrl,
        undefined,
        resolveRequestProxy(cfg, id, usableCredentials[keyIndex]).upstreamProxyUrl,
      );
      const isTransientRetryable =
        result.status === 429 ||
        result.status === 500 ||
        result.status === 502 ||
        result.status === 503 ||
        result.status === 504;
      const shouldTryNextKey = isTransientRetryable || result.status === 403;
      if (!shouldTryNextKey) break;
      if (result.status === 429) {
        limitedKey = currentKey;
        if (currentKey) await markKeyRateLimited(c.env, currentKey, 60, id);
      }
      if (subrequestsUsed >= MAX_TEST_SUBREQUESTS_PER_INVOCATION) break;
      if (keyIndex + 1 < usableCredentials.length) continue;
      if (!isTransientRetryable || !allowExtraRetries) break;
      await new Promise((resolve) => setTimeout(resolve, id === "pollinations" ? 2500 : 1000));
      subrequestsUsed += 1;
      result = await executeDirectProviderTest(
        c.env,
        id,
        currentKey,
        model,
        providerTestTimeoutMs,
        effectiveBaseUrl,
        undefined,
        resolveRequestProxy(cfg, id, usableCredentials[keyIndex]).upstreamProxyUrl,
      );
    }
    if (result?.status === 429) {
      rateLimited = true;
      retryAfterSeconds = Math.max(retryAfterSeconds, id === "pollinations" ? 5 : 3);
      if (limitedKey && usableCredentials.length > 1) {
        usableCredentials = usableCredentials.filter((entry) => entry.apiKey !== limitedKey);
      }
    }
    return result!;
  };

  // Stream one JSON object per line (application/x-ndjson) so the dashboard can
  // paint each badge the moment its model finishes.
  const encoder = new TextEncoder();
  const concurrency = Math.max(1, Math.min(6, targetModels.length));
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (payload: unknown) => controller.enqueue(encoder.encode(`${JSON.stringify(payload)}\n`));
      send({ type: "start", total: targetModels.length, skipped: skipped.length });
      let next = 0;
      const deferred: string[] = [];
      const worker = async () => {
        for (;;) {
          const index = next++;
          if (index >= targetModels.length) return;
          const model = targetModels[index];
          if (rateLimited || subrequestsUsed >= MAX_TEST_SUBREQUESTS_PER_INVOCATION) {
            deferred.push(model);
            continue;
          }
          try {
            const result = await testOne(model);
            send({ type: "result", result });
          } catch (err: unknown) {
            send({
              type: "result",
              result: {
                provider: id,
                model,
                status: 0,
                latency_ms: 0,
                success: false,
                classification: "other_error",
                error: err instanceof Error ? err.message : String(err),
              },
            });
          }
        }
      };
      try {
        await Promise.all(Array.from({ length: concurrency }, () => worker()));
        const remaining = [...deferred, ...skipped];
        send({
          type: "done",
          skipped: remaining,
          ...(rateLimited ? { rateLimited: true, retryAfter: retryAfterSeconds } : {}),
        });
      } catch (err: unknown) {
        send({ type: "error", error: err instanceof Error ? err.message : String(err) });
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    },
  });
});

adminRouter.delete("/providers/:id/models", async (c) => {
  const id = normalizeProviderId(c.req.param("id"));
  const parsed = await readBodyStrict(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as { model: string };
  const model = body.model?.trim();
  if (!model) return c.json({ error: { message: "Model name is required", type: "validation" } }, 400);
  const cfg = await mutateAdminConfig(c.env, (cfg) => {
    if (!cfg.removedModels) cfg.removedModels = {};
    if (!cfg.removedModels[id]) cfg.removedModels[id] = [];
    if (!cfg.removedModels[id].includes(model)) {
      cfg.removedModels[id].push(model);
    }
    if (cfg.customProviders[id]) {
      cfg.customProviders[id].models = cfg.customProviders[id].models.filter((m) => m !== model);
    }
    if (cfg.customModels[id]) {
      cfg.customModels[id] = (cfg.customModels[id] || []).filter((m) => m !== model);
    }
    cfg.modelStates[id + "/" + model] = { enabled: false };
  });
  await removeCompiled(c.env, [{ providerId: id, modelId: model }]);
  return c.json({
    ok: true,
    id,
    model,
    removedModels: cfg.removedModels,
    customModels: cfg.customModels,
    customProviders: cfg.customProviders,
  });
});

adminRouter.get("/models", async (c) => {
  const q = (c.req.query("q") || "").toLowerCase();
  const cfg = await getAdminConfig(c.env);
  const allModels: Array<{ id: string; provider: string; enabled: boolean }> = [];
  // Built-in providers first, then custom ones: `providerModelList` already
  // subtracts `removedModels` and disabled `modelStates`; the provider flag is
  // the only remaining gate.
  for (const pid of Object.keys(PROVIDER_REGISTRY)) {
    if (cfg.customProviders?.[pid]) continue;
    const enabled = cfg.providerStates[pid]?.enabled ?? true;
    for (const m of providerModelList(cfg, pid)) {
      allModels.push({
        id: m,
        provider: pid,
        enabled: enabled && (cfg.modelStates[pid + "/" + m]?.enabled ?? true),
      });
    }
  }
  for (const pid of Object.keys(cfg.customProviders || {})) {
    const enabled = cfg.providerStates[pid]?.enabled ?? true;
    for (const m of providerModelList(cfg, pid)) {
      allModels.push({
        id: m,
        provider: pid,
        enabled: enabled && (cfg.modelStates[pid + "/" + m]?.enabled ?? true),
      });
    }
  }
  const filtered = q
    ? allModels.filter((m) => m.id.toLowerCase().includes(q) || m.provider.toLowerCase().includes(q))
    : allModels;
  return c.json({ models: filtered.slice(0, 200), total: filtered.length });
});

adminRouter.post("/models", async (c) => {
  const parsed = await readBodyStrict(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as { provider: string; model: string };
  const model = body.model?.trim();
  const provider = normalizeProviderId(body.provider?.trim() || "");
  if (!model || !provider) {
    return c.json({ error: { message: "provider and model are required", type: "validation" } }, 400);
  }
  const cfg = await mutateAdminConfig(c.env, (cfg) => {
    if (!cfg.removedModels) cfg.removedModels = {};
    if (cfg.removedModels[provider]) {
      cfg.removedModels[provider] = cfg.removedModels[provider].filter((m) => m !== model);
    }
    if (cfg.customProviders[provider]) {
      const list = cfg.customProviders[provider].models;
      if (!list.includes(model)) list.push(model);
    } else {
      cfg.customModels[provider] = Array.from(new Set([...(cfg.customModels[provider] || []), model]));
    }
    const mk = provider + "/" + model;
    if (cfg.modelStates[mk]) delete cfg.modelStates[mk];
  });
  // Same write path as the provider-scoped add: classify the id and compile its
  // `model:meta` / `model:route:*` rows so the model is immediately routable.
  const compiled = await compileProvider(c.env, cfg, provider, { useDict: true });
  return c.json({
    ok: true,
    provider,
    model,
    customModels: cfg.customModels,
    compiled: compiled ?? { ok: false },
  });
});

adminRouter.post("/models/toggle", async (c) => {
  const parsed = await readBodyStrict(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as { provider: string; model: string; enabled?: boolean };
  const provider = normalizeProviderId(body.provider?.trim() || "");
  const model = body.model?.trim();
  if (!provider || !model) {
    return c.json({ error: { message: "provider and model are required", type: "validation" } }, 400);
  }
  const mk = `${provider}/${model}`;
  const cfg = await mutateAdminConfig(c.env, (cfg) => {
    const current = cfg.modelStates[mk]?.enabled ?? true;
    cfg.modelStates[mk] = { enabled: typeof body.enabled === "boolean" ? body.enabled : !current };
  });
  const target = { providerId: provider, modelId: model };
  const enabledNow = cfg.modelStates[mk].enabled;
  const compiled = enabledNow
    ? await compileProvider(c.env, cfg, provider, { useDict: false })
    : await removeCompiled(c.env, [target]);
  // P1-S8: a failed compile/remove is not a successful toggle: the model would
  // stay unroutable (or stay routable while "disabled") and the 200 hid it.
  return c.json({
    ok: compiled?.ok !== false,
    provider,
    model,
    enabled: enabledNow,
    compiled,
  });
});

/**
 * Batch counterpart of `/models/toggle` (used by "Disable failed models"): one
 * config write and one compile/remove pass for the whole list, instead of
 * N requests × (config read-modify-write + compile).
 */
adminRouter.post("/models/toggle-batch", async (c) => {
  const parsed = await readBodyStrict(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as { provider: string; models?: string[]; enabled?: boolean };
  const provider = normalizeProviderId(body.provider?.trim() || "");
  const models = Array.from(
    new Set(
      (Array.isArray(body.models) ? body.models : [])
        .map((m) => (typeof m === "string" ? m.trim() : ""))
        .filter(Boolean),
    ),
  );
  if (!provider || models.length === 0) {
    return c.json({ error: { message: "provider and models are required", type: "validation" } }, 400);
  }
  // A single `enabled` flag applies to all; otherwise each model is flipped.
  const cfg = await mutateAdminConfig(c.env, (cfg) => {
    for (const model of models) {
      const mk = `${provider}/${model}`;
      const current = cfg.modelStates[mk]?.enabled ?? true;
      cfg.modelStates[mk] = { enabled: typeof body.enabled === "boolean" ? body.enabled : !current };
    }
  });
  const states = Object.fromEntries(models.map((model) => [model, cfg.modelStates[`${provider}/${model}`].enabled]));
  const disabledNow = models.filter((model) => !states[model]);
  // At most one compile pass (adds the now-enabled rows) and one remove pass
  // (drops the now-disabled rows), regardless of how many models are toggled.
  const compiled = await compileProvider(c.env, cfg, provider, { useDict: false });
  // The raw `removeCompiledModels` throw after the config write turned the
  // answer into a 500. The safe wrapper reports the failure instead; the
  // config state stays as written and the client sees which part failed.
  const removed = disabledNow.length
    ? await removeCompiled(
        c.env,
        disabledNow.map((modelId) => ({ providerId: provider, modelId })),
      )
    : { ok: true };
  const ok = compiled?.ok !== false && removed.ok !== false;
  return c.json({
    ok,
    provider,
    disabled: disabledNow,
    models: models.map((model) => ({ model, enabled: states[model] })),
    compiled: compiled ?? { ok: false },
    removed,
    ...(ok
      ? {}
      : {
          error: {
            message: `Model state was saved but the compiled routes could not be fully updated: ${
              [compiled?.ok === false ? compiled.error : "", removed.ok === false ? removed.error : ""]
                .filter(Boolean)
                .join("; ") || "unknown error"
            }`,
            type: "compile_failed",
            code: "compile_failed",
          },
        }),
  });
});

// ---------------------------------------------------------------------------
// Compiled model routes — batch sync + reclassify (Phase 3 write path)
// ---------------------------------------------------------------------------
/**
 * Runs a model sync batch and separates the two `null` outcomes (P1-S7): a
 * missing KV (503, "not configured") and a compile/storage failure (500 with
 * the caught reason) used to be reported as the same "OMNI_KEYS is not
 * configured" 503.
 */
async function runModelSync(
  c: any,
  providerId: string | undefined,
  cursor: number | undefined,
  options: { useDict?: boolean; reclassify?: boolean; forceDict?: boolean },
): Promise<{ ok: true; result: Record<string, unknown> } | { ok: false; response: Response }> {
  if (!c.env.OMNI_KEYS) {
    return {
      ok: false,
      response: c.json(
        { ok: false, error: "Model route store (OMNI_KEYS) is not configured", code: "kv_not_configured", processed: 0, nextCursor: null },
        503,
      ),
    };
  }
  const cfg = await getAdminConfig(c.env);
  // Compile errors are logged inside syncModelsBatch; surface the last one.
  takeLastModelSyncError();
  const result = await syncModelsBatch(c.env, cfg, providerId, cursor, options);
  if (!result) {
    const reason = takeLastModelSyncError() || "Model sync failed";
    return {
      ok: false,
      response: c.json(
        { ok: false, error: reason, code: "compile_failed", processed: 0, nextCursor: null },
        500,
      ),
    };
  }
  return { ok: true, result: result as unknown as Record<string, unknown> };
}

adminRouter.post("/models/sync", async (c) => {
  // No body is the common dashboard call (full sync): body is optional.
  const parsed = await readBodyStrict(c, { allowEmpty: true });
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as {
    provider?: string;
    cursor?: number;
  };
  const providerId = body.provider ? normalizeProviderId(body.provider) : undefined;
  const run = await runModelSync(c, providerId, body.cursor, { useDict: true });
  if (!run.ok) return run.response;
  return c.json({ ok: true, ...run.result });
});

/**
 * POST /models/resync — run a FULL Sync server-side in one call.
 *
 * The dashboard loop (`POST /models/sync` with `nextCursor`) can be interrupted
 * by a closed tab, a reload or a flaky connection; the store then keeps the
 * lists of a half-finished pass, which is exactly how a provider ends up in the
 * catalog but not in `/v1/models`. This endpoint walks every page itself and
 * only marks the store synced on the last page (the compile already rewrites
 * every touched fragment, so it also refreshes stale single-kind rows).
 */
adminRouter.post("/models/resync", async (c) => {
  const kv = c.env.OMNI_KEYS;
  if (!kv) {
    return c.json({ ok: false, error: "Model route store (OMNI_KEYS) is not configured", code: "kv_not_configured" }, 503);
  }
  const parsed = await readBodyStrict(c, { allowEmpty: true });
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as { provider?: string };
  const providerId = body.provider ? normalizeProviderId(body.provider) : undefined;

  const cfg = await getAdminConfig(c.env);
  const total = enabledTargets(cfg, providerId).length;
  let cursor: number | undefined;
  let pages = 0;
  let processed = 0;
  for (;;) {
    takeLastModelSyncError();
    const result = await syncModelsBatch(c.env, cfg, providerId, cursor, { useDict: true });
    if (!result) {
      return c.json(
        {
          ok: false,
          error: takeLastModelSyncError() || "Model sync failed",
          code: "compile_failed",
          processed,
          pages,
          total,
        },
        500,
      );
    }
    pages += 1;
    processed += result.processed;
    if (result.nextCursor === null) break;
    cursor = result.nextCursor;
    // Guard against a page that makes no progress.
    if (result.processed === 0) break;
  }
  return c.json({ ok: true, processed, pages, total, synced: await (await import("@/models/compile")).readSynced(kv) });
});

/**
 * GET /models/sync/status — a one-call health check of the compiled store.
 *
 * Answers "is the compiled list authoritative, which providers/kind lists it
 * has, and did the last compile fail?" so a live check does not have to
 * infer it from /v1/models counts. `lastError` outlives the request that
 * recorded it (sync failures are otherwise only visible in the 500 body).
 */
adminRouter.get("/models/sync/status", async (c) => {
  const kv = c.env.OMNI_KEYS;
  if (!kv) {
    return c.json({ ok: false, error: "Model route store (OMNI_KEYS) is not configured", code: "kv_not_configured" }, 503);
  }
  const cfg = await getAdminConfig(c.env);
  const providers = await listCompiledProviders(kv);
  const lists: Record<string, number> = {};
  for (const kind of ["all", "chat", "embedding", "image", "stt", "tts", "decision", "rerank"]) {
    lists[kind] = await countCompiledList(kv, kind);
  }
  return c.json({
    ok: true,
    synced: await (await import("@/models/compile")).readSynced(kv as unknown as import("@/models/dict").DictKv),
    // Per-provider enabled/routes/listed counts: the fastest way to see which
    // provider the compile dropped.
    coverage: await syncCoverage(kv as unknown as import("@/models/dict").DictKv, cfg),
    lists,
    providerCount: providers.length,
    providers,
    lastError: peekLastModelSyncError(),
  });
});

adminRouter.post("/models/reclassify", async (c) => {
  const parsed = await readBodyStrict(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as { provider?: string; cursor?: number; forceDict?: boolean };
  const providerId = body.provider ? normalizeProviderId(body.provider) : undefined;
  // Re-classify family/default-grade entries with the current rules.
  const run = await runModelSync(c, providerId, body.cursor, {
    useDict: true,
    forceDict: body.forceDict === true,
    reclassify: true,
  });
  if (!run.ok) return run.response;
  return c.json({ ok: true, reclassified: true, ...run.result });
});

adminRouter.put("/models/override", async (c) => {
  const parsed = await readBodyStrict(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as {
    provider?: string;
    model?: string;
    kind?: number;
    caps?: number;
    ctx?: number;
    /** `true` reverts the manual override for this model. */
    reset?: boolean;
  };
  const provider = normalizeProviderId(body.provider?.trim() || "");
  const model = body.model?.trim();
  if (!provider || !model) {
    return c.json({ error: { message: "provider and model are required", type: "validation" } }, 400);
  }
  const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined);
  const KIND_MASK = 127; // CHAT|EMBEDDING|IMAGE|STT|TTS|DECISION|RERANK
  const CAPS_MASK = 31; // TOOLS|VISION|REASONING|CODING|STRUCTURED_OUTPUT
  const reject = (message: string) =>
    c.json({ error: { message, type: "validation", code: "invalid_override" } }, 400);
  if (!body.reset) {
    if (body.kind !== undefined && body.kind !== null) {
      const kind = num(body.kind);
      if (kind === undefined || (kind & ~KIND_MASK) !== 0) {
        return reject(`kind must be an endpoint bitmask integer 0-${KIND_MASK}.`);
      }
    }
    if (body.caps !== undefined && body.caps !== null) {
      const caps = num(body.caps);
      if (caps === undefined || (caps & ~CAPS_MASK) !== 0) {
        return reject(`caps must be a capability bitmask integer 0-${CAPS_MASK}.`);
      }
    }
    if (body.ctx !== undefined && body.ctx !== null && num(body.ctx) === undefined) {
      return reject("ctx must be a non-negative integer (0 = unknown).");
    }
  }
  const patch = body.reset
    ? undefined
    : {
        ...(num(body.kind) !== undefined ? { kind: num(body.kind) } : {}),
        ...(num(body.caps) !== undefined ? { caps: num(body.caps) } : {}),
        ...(num(body.ctx) !== undefined ? { ctx: num(body.ctx) } : {}),
      };
  const cfg = await getAdminConfig(c.env);
  if (body.reset) {
    // Reset: reclassify from the current rules and dictionary (an override is
    // never recomputed otherwise).
    const kv = c.env.OMNI_KEYS as unknown as import("@/models/dict").DictKv | undefined;
    const { patchMetaMap, readMetaMap } = await import("@/models/dict");
    const canon = canonOf(provider, model);
    if (kv) {
      // Drop the override first: reclassification keeps src = override.
      const existing = (await readMetaMap(kv))[canon];
      if (existing) await patchMetaMap(kv, { [canon]: [existing[0], existing[1], existing[2], 4, existing[4]] });
    }
    const compiled = await compileProvider(c.env, cfg, provider, { reclassify: true, useDict: true });
    const meta = kv ? (await readMetaMap(kv))[canon] : undefined;
    return c.json({ ok: true, provider, model, reset: true, meta, compiled: compiled?.routes ?? 0 });
  }
  if (!patch || Object.keys(patch).length === 0) {
    return c.json({ error: { message: "Provide kind, caps or ctx (or reset: true).", type: "validation" } }, 400);
  }
  const saved = await setModelOverride(c.env, { providerId: provider, modelId: model, override: patch });
  return c.json({ ok: Boolean(saved), provider, model, override: patch, ...(saved || {}) });
});

adminRouter.get("/models/routes", async (c) => {
  const cfg = await getAdminConfig(c.env);
  const kv = c.env.OMNI_KEYS as unknown as import("@/models/dict").DictKv | undefined;
  const meta = kv ? await (await import("@/models/dict")).readMetaMap(kv) : {};
  const provider = c.req.query("provider");
  const targets = provider ? routeTargetsFor(cfg, normalizeProviderId(provider)) : null;
  return c.json({
    ok: true,
    metaCount: Object.keys(meta).length,
    ...(targets ? { provider: normalizeProviderId(provider!), models: targets.models.length, disabled: targets.allModels.length - targets.models.length } : {}),
  });
});

// ---------------------------------------------------------------------------
// Search config — API keys masked in GET response; masked values ignored on POST
// ---------------------------------------------------------------------------
const SEARCH_KEY_ROUTES: Array<{ id: string; field: keyof AdminSearchConfig }> = [
  { id: "serper", field: "serperApiKey" },
  { id: "brave", field: "braveApiKey" },
  { id: "tavily", field: "tavilyApiKey" },
  { id: "firecrawl", field: "firecrawlApiKey" },
  { id: "exa", field: "exaApiKey" },
  { id: "context7", field: "context7ApiKey" },
  { id: "linkup", field: "linkupApiKey" },
  { id: "searchapi", field: "searchapiApiKey" },
  { id: "ydc", field: "ydcApiKey" },
];

async function serializeSearchConfig(
  env: EnvBindings,
  cfg: Awaited<ReturnType<typeof getAdminConfig>>
): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {
    engine: cfg.searchConfig.activeProvider || "auto",
    activeProvider: cfg.searchConfig.activeProvider || "auto",
    searchOrder: normalizeSearchOrder(cfg.searchConfig.searchOrder),
    disabledSearchProviders: (cfg.searchConfig.disabledSearchProviders || []).filter((id) =>
      SEARCH_PROVIDER_ORDER.includes(id)
    ),
    fetchOrder: normalizeFetchOrder(cfg.searchConfig.fetchOrder),
    disabledFetchProviders: (cfg.searchConfig.disabledFetchProviders || []).filter((id) =>
      FETCH_PROVIDER_ORDER.includes(id as any)
    ),
    searxngUrl: cfg.providerBaseUrls?.searxng || cfg.searchConfig.searxngUrl || "",
  };

  for (const { id, field } of SEARCH_KEY_ROUTES) {
    const stored = await getStoredProviderCredentials(env, id);
    const first = stored.find((cred) => cred.enabled !== false)?.apiKey;
    out[field] = maskSecret(first || String(cfg.searchConfig?.[field] || ""));
  }

  return out;
}

/**
 * Search configuration for the Web Search / Web Fetch provider pages: the
 * engine order, the active engine, per-engine metadata (free tier, docs) and a
 * ready-to-run example. Single source of truth: `searchConfig.activeProvider`.
 */
adminRouter.get("/search/config", async (c) => {
  const cfg = await getAdminConfig(c.env);
  const activeProvider = cfg.searchConfig?.activeProvider || "auto";
  // `?provider=<id>` scopes the example to that engine (the provider detail
  // page) instead of the globally active one. Unknown ids fall back to the
  // active engine so the example is always runnable.
  const requestedProvider = (c.req.query("provider") || "").trim().toLowerCase();
  const exampleProvider = isSearchProviderId(requestedProvider) ? requestedProvider : activeProvider;
  const sampleEngine =
    exampleProvider === "auto" ? "tavily" : exampleProvider;
  const engines = Object.values(SEARCH_PROVIDERS).map((definition) => ({
    id: definition.id,
    name: definition.name,
    category: definition.category,
    roles: definition.roles,
    description: definition.description,
    requiresKey: definition.requiresKey,
    website: definition.website,
    apiKeyUrl: definition.apiKeyUrl,
    notice: definition.notice,
    isActive: activeProvider === definition.id,
  }));
  const origin = new URL(c.req.url).origin;
  const searchOrder = normalizeSearchOrder(cfg.searchConfig?.searchOrder);
  const fetchOrder = normalizeFetchOrder(cfg.searchConfig?.fetchOrder);
  const fetchProviderExample = FETCH_PROVIDER_ORDER.includes(requestedProvider as any)
    ? requestedProvider
    : fetchOrder[0] || "jina-reader";
  return c.json({
    ok: true,
    activeProvider,
    order: searchOrder,
    fetchOrder,
    disabledSearchProviders: cfg.searchConfig?.disabledSearchProviders || [],
    disabledFetchProviders: cfg.searchConfig?.disabledFetchProviders || [],
    engines,
    example: {
      endpoint: `${origin}/v1/search`,
      method: "POST",
      request: {
        provider: exampleProvider,
        query: "cloudflare workers limits",
        limit: 5,
      },
      curl: [
        `curl -sS ${origin}/v1/search \\`,
        "  -H \"Authorization: Bearer $EDGEROUTER_KEY\" \\",
        "  -H \"Content-Type: application/json\" \\",
        `  -d '${JSON.stringify({ provider: exampleProvider, query: "cloudflare workers limits", limit: 5 })}'`,
      ].join("\n"),
      sampleResponse: {
        query: "cloudflare workers limits",
        provider: sampleEngine,
        took_ms: 412,
        total_results: 1,
        results: [
          {
            title: "Limits · Cloudflare Workers docs",
            url: "https://developers.cloudflare.com/workers/platform/limits/",
            content: "Workers plans differ in CPU time, memory, subrequests…",
            engine: sampleEngine,
          },
        ],
      },
    },
    fetchExample: {
      endpoint: `${origin}/v1/web/fetch`,
      method: "POST",
      request: {
        provider: fetchProviderExample,
        url: "https://example.com",
      },
      curl: [
        `curl -sS ${origin}/v1/web/fetch \\`,
        "  -H \"Authorization: Bearer $EDGEROUTER_KEY\" \\",
        "  -H \"Content-Type: application/json\" \\",
        `  -d '${JSON.stringify({ provider: fetchProviderExample, url: "https://example.com" })}'`,
      ].join("\n"),
    },
  });
});

adminRouter.get("/search", async (c) => {
  const cfg = await getAdminConfig(c.env);
  return c.json({
    ok: true,
    searchConfig: await serializeSearchConfig(c.env, cfg),
    hasTavilyEnv: Boolean(c.env.TAVILY_API_KEYS),
  });
});

adminRouter.post("/search", async (c) => {
  const parsed = await readBodyStrict(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as Record<string, unknown>;
  const activeProvider =
    typeof body.engine === "string"
      ? body.engine
      : typeof body.activeProvider === "string"
        ? body.activeProvider
        : undefined;

  // Never activate a search engine that cannot serve a request: a provider
  // whose definition requires a key needs at least one enabled credential
  // (stored or from the environment). Keyless engines (e.g. Jina Reader) pass.
  // A key submitted in the same legacy request counts once it is stored below.
  const activating = activeProvider && activeProvider !== "auto" ? activeProvider : "";
  if (activating) {
    const definition = getSearchProviderDefinition(activating);
    if (!definition) {
      return c.json({ ok: false, error: `Unknown search engine "${activating}"` }, 400);
    }
    if (definition.requiresKey) {
      const route = SEARCH_KEY_ROUTES.find((r) => r.id === definition.id);
      const incoming = route ? body[route.field] : undefined;
      const postedKey =
        typeof incoming === "string" && incoming.trim() && !incoming.includes("****");
      if (!postedKey) {
        const credentials = await getProviderCredentials(c.env, definition.id).catch(() => []);
        if (credentials.length === 0) {
          return c.json(
            {
              ok: false,
              error: `Add a connection (API key) for ${definition.name} before making it the active search engine.`,
            },
            400
          );
        }
      }
    }
  }

  await mutateAdminConfig(c.env, (cfg) => {
    const nextSearchConfig = {
      ...cfg.searchConfig,
      activeProvider: (activeProvider || (Array.isArray(body.searchOrder) ? "auto" : cfg.searchConfig?.activeProvider) || "auto") as any,
    };
    if (Array.isArray(body.searchOrder)) {
      nextSearchConfig.searchOrder = normalizeSearchOrder(body.searchOrder.map(String));
    }
    if (Array.isArray(body.disabledSearchProviders)) {
      nextSearchConfig.disabledSearchProviders = Array.from(
        new Set(
          body.disabledSearchProviders
            .map((id) => String(id || "").trim().toLowerCase())
            .filter((id) => SEARCH_PROVIDER_ORDER.includes(id))
        )
      );
    }
    if (Array.isArray(body.fetchOrder)) {
      nextSearchConfig.fetchOrder = normalizeFetchOrder(body.fetchOrder.map(String));
    }
    if (Array.isArray(body.disabledFetchProviders)) {
      nextSearchConfig.disabledFetchProviders = Array.from(
        new Set(
          body.disabledFetchProviders
            .map((id) => String(id || "").trim().toLowerCase())
            .filter((id) => FETCH_PROVIDER_ORDER.includes(id as any))
        )
      );
    }
    cfg.searchConfig = nextSearchConfig;
    if (typeof body.searxngUrl === "string") {
      if (!cfg.providerBaseUrls) cfg.providerBaseUrls = {};
      const trimmed = body.searxngUrl.trim();
      if (trimmed) cfg.providerBaseUrls.searxng = trimmed;
      else delete cfg.providerBaseUrls.searxng;
      cfg.searchConfig.searxngUrl = "";
    }
  });

  // Legacy clients still POST keys here. Store them in the provider credential
  // store so the new Providers UI sees the same source of truth.
  for (const { id, field } of SEARCH_KEY_ROUTES) {
    const incoming = body[field];
    if (typeof incoming !== "string") continue;
    const trimmed = incoming.trim();
    if (!trimmed || trimmed.includes("****")) continue;
    await appendProviderKeys(c.env, id, [trimmed]);
  }

  const cfg = await getAdminConfig(c.env);
  return c.json({ ok: true, searchConfig: await serializeSearchConfig(c.env, cfg) });
});

adminRouter.post("/search/test", async (c) => {
  const { dispatchSearch } = await import("@/search/dispatcher");
  const parsed = await readBodyStrict(c, { allowEmpty: true });
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as { query: string; provider?: string };
  if (!body.query) return c.json({ error: "query is required" }, 400);
  try {
    const rr = await dispatchSearch({ query: body.query, provider: body.provider as any }, c.env);
    return c.json({ ok: true, engine: rr.provider, took_ms: rr.took_ms, results: rr.results || [], total_results: rr.total_results });
  } catch (err: unknown) {
    return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

adminRouter.post("/fetch/test", async (c) => {
  const { resolveFetchProviders, dispatchFetchCascade } = await import("@/search/fetchCascade");
  const parsed = await readBodyStrict(c, { allowEmpty: true });
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as { url?: string; provider?: string };
  const targetUrl = String(body.url || "").trim();
  if (!targetUrl) return c.json({ ok: false, error: "url is required" }, 400);
  try {
    const startedAt = Date.now();
    const cfg = await getAdminConfig(c.env);
    const { enabled, unusable } = await resolveFetchProviders(c.env, cfg);
    const targetList = body.provider && FETCH_PROVIDER_ORDER.includes(body.provider as any)
      ? [body.provider as "jina-reader" | "firecrawl"]
      : enabled;
    if (targetList.length === 0) {
      const notes = unusable.map((u) => `${u.id} (${u.reason})`).join(", ");
      return c.json({ ok: false, error: `No enabled fetch providers available.${notes ? ` (${notes})` : ""}` }, 400);
    }
    const result = await dispatchFetchCascade(c.env, cfg, targetUrl, targetList, body.provider);
    return c.json({
      ok: true,
      provider: result.provider,
      took_ms: Date.now() - startedAt,
      title: result.response.title,
      url: result.response.url,
      content: result.response.content,
    });
  } catch (err: unknown) {
    return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

// ---------------------------------------------------------------------------
// Virtual keys — protected by master AUTH_TOKEN
// ---------------------------------------------------------------------------
function isVirtualKeyRestricted(vk: { restricted?: boolean; allowedModels?: string[] }): boolean {
  if (typeof vk.restricted === "boolean") return vk.restricted;
  // Same rule `isPrincipalRestricted` applies to the resolved principal: an
  // empty allowlist or a bare "*" does not restrict anything (P1-A1).
  const list = vk.allowedModels || [];
  return list.length > 0 && !list.includes("*");
}

/**
 * Allowlist entries that match no known model / combo id.
 *
 * Entries are never dropped: the admin may allow-list a model that is not
 * registered yet. They are flagged in the API so a stale id (e.g. a model that
 * was removed upstream) is visible instead of silently useless.
 */
function unknownAllowedModels(
  vk: { allowedModels?: string[] },
  cfg: AdminConfig
): string[] {
  const list = (vk.allowedModels || []).filter((m) => m && m !== "*");
  if (list.length === 0) return [];
  const known = new Set<string>();
  for (const m of listAllAvailableModels(cfg)) {
    known.add(m.modelId.toLowerCase());
    // Custom entries are canonical `provider/model`; also accept the bare id
    // and the combined form the client sends.
    const prefix = `${m.providerId}/`;
    if (m.modelId.startsWith(prefix)) {
      const bare = m.modelId.slice(prefix.length);
      known.add(bare.toLowerCase());
      known.add(`${m.providerId}/${bare}`.toLowerCase());
    } else {
      known.add(`${m.providerId}/${m.modelId}`.toLowerCase());
    }
  }
  // Combo ids are stored model ids too (they are callable as `model`).
  for (const comboId of Object.keys(cfg.combos || {})) known.add(comboId.toLowerCase());

  return list.filter((entry) => {
    const raw = entry.trim().toLowerCase();
    if (raw.endsWith("/*")) {
      // Provider wildcard: valid when the provider exists (built-in or custom).
      const providerId = normalizeProviderId(raw.slice(0, -2));
      return !(
        PROVIDER_REGISTRY[providerId] ||
        cfg.customProviders?.[providerId] ||
        getProviderConfig(providerId)
      );
    }
    return !known.has(raw);
  });
}

adminRouter.get("/virtual-keys", async (c) => {
  // `?fresh=1` bypasses the 5 s isolate cache: the dashboard asks for it right
  // after a create/patch/delete so it never renders a pre-write copy.
  const cfg = c.req.query("fresh") ? await getAdminConfigFresh(c.env) : await getAdminConfig(c.env);
  // Request counters live in their own KV blob (batched from `recordUsage`),
  // not in the config every write would have to rewrite.
  // Land a pending counter delta before reading (idempotent, one write max).
  await flushVirtualKeyCounters(c.env).catch(() => {});
  const counters: Record<string, { requestsCount: number; lastUsedAt?: string }> = await loadVirtualKeyCounters(
    c.env,
  ).catch(() => ({}));
  return c.json({
    keys: Object.values(cfg.virtualKeys || {}).map((vk) => ({
      id: vk.id,
      name: vk.name,
      key: vk.id,
      keyPreview: maskSecret(vk.id),
      createdAt: vk.createdAt,
      requestsCount: counters[vk.id]?.requestsCount ?? vk.totalRequests ?? 0,
      lastUsedAt: counters[vk.id]?.lastUsedAt ?? vk.lastUsedAt,
      restricted: isVirtualKeyRestricted(vk),
      allowedModels: vk.allowedModels || [],
      unknownAllowedModels: unknownAllowedModels(vk, cfg),
      rpmLimit: vk.rpmLimit,
      dailyBudgetUsd: vk.dailyBudgetUsd,
      monthlyBudgetUsd: vk.monthlyBudgetUsd,
      enabled: vk.enabled,
    })),
  });
});
/**
 * Validates and normalizes the allowlist of a (potentially) restricted key.
 *
 * P1-A2: `restricted: true` with `["*"]` was stored as "Restricted" while the
 * matcher lets `*` through every model. The wildcard is stripped (an empty
 * allowlist on a restricted key is deny-all, which the UI already warns about).
 */
function normalizeAllowedModels(raw: unknown, restricted: boolean): { ok: true; allowed: string[] } | { ok: false; message: string } {
  if (raw !== undefined && (!Array.isArray(raw) || raw.some((s) => typeof s !== "string"))) {
    return { ok: false, message: "allowedModels must be an array of model ids." };
  }
  const list = (Array.isArray(raw) ? raw : []).map((s) => s.trim()).filter(Boolean);
  const nonStar = list.filter((s) => s !== "*");
  if (restricted) return { ok: true, allowed: nonStar };
  return { ok: true, allowed: nonStar.length > 0 ? nonStar : ["*"] };
}

adminRouter.post("/virtual-keys", async (c) => {
  const parsed = await readBodyStrict(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as {
    name?: unknown;
    restricted?: boolean;
    allowedModels?: unknown;
    rpmLimit?: unknown;
    dailyBudgetUsd?: unknown;
    monthlyBudgetUsd?: unknown;
  };
  if (body.name !== undefined && typeof body.name !== "string") {
    return c.json({ error: { message: "name must be a string.", type: "validation" } }, 400);
  }
  const name = (body.name as string | undefined)?.trim() || "EdgeRouter Client";
  const limits = parseVirtualKeyLimits(body);
  if (!limits.ok) {
    return c.json({ error: { message: limits.message, type: "validation" } }, 400);
  }
  const keyId = "sk-" + crypto.randomUUID().replace(/-/g, "").slice(0, 24);
  const hasExplicitRestricted = typeof body.restricted === "boolean";
  const rawList = Array.isArray(body.allowedModels)
    ? body.allowedModels.map((s) => (typeof s === "string" ? s.trim() : "")).filter(Boolean)
    : [];
  const restricted = hasExplicitRestricted
    ? Boolean(body.restricted)
    : Boolean(rawList.length && !rawList.includes("*"));
  const normalized = normalizeAllowedModels(body.allowedModels, restricted);
  if (!normalized.ok) {
    return c.json({ error: { message: normalized.message, type: "validation" } }, 400);
  }
  const allowed = normalized.allowed;
  const createdAt = new Date().toISOString();
  await mutateAdminConfig(c.env, (cfg) => {
    cfg.virtualKeys[keyId] = {
      id: keyId,
      name,
      createdAt,
      restricted,
      allowedModels: allowed,
      rpmLimit: limits.limits.rpmLimit,
      dailyBudgetUsd: limits.limits.dailyBudgetUsd,
      monthlyBudgetUsd: limits.limits.monthlyBudgetUsd,
      totalRequests: 0,
      enabled: true,
    };
  });
  // Record the key's resolution fields on their own so a fresh key works on
  // the first request from any colo, not after the config document propagates.
  await markVirtualKeyCreated(c.env, {
    id: keyId,
    name,
    createdAt,
    restricted,
    allowedModels: allowed,
    rpmLimit: limits.limits.rpmLimit,
    dailyBudgetUsd: limits.limits.dailyBudgetUsd,
    monthlyBudgetUsd: limits.limits.monthlyBudgetUsd,
    totalRequests: 0,
    enabled: true,
  }).catch(() => {});
  return c.json({
    ok: true,
    key: {
      id: keyId,
      name,
      key: keyId,
      keyPreview: maskSecret(keyId),
      createdAt,
      requestsCount: 0,
      restricted,
      allowedModels: allowed,
      rpmLimit: limits.limits.rpmLimit,
      dailyBudgetUsd: limits.limits.dailyBudgetUsd,
      monthlyBudgetUsd: limits.limits.monthlyBudgetUsd,
      enabled: true,
    },
  });
});

adminRouter.patch("/virtual-keys/:id", async (c) => {
  const id = c.req.param("id");
  const parsed = await readBodyStrict(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as {
    name?: unknown;
    enabled?: unknown;
    restricted?: unknown;
    allowedModels?: unknown;
    rpmLimit?: unknown;
    dailyBudgetUsd?: unknown;
    monthlyBudgetUsd?: unknown;
  };
  if (body.name !== undefined && typeof body.name !== "string") {
    return c.json({ error: { message: "name must be a string.", type: "validation" } }, 400);
  }
  if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
    return c.json({ error: { message: "enabled must be a boolean.", type: "validation" } }, 400);
  }
  if (body.restricted !== undefined && typeof body.restricted !== "boolean") {
    return c.json({ error: { message: "restricted must be a boolean.", type: "validation" } }, 400);
  }
  const limits = parseVirtualKeyLimits(body);
  if (!limits.ok) {
    return c.json({ error: { message: limits.message, type: "validation" } }, 400);
  }
  const current = await getAdminConfig(c.env);
  if (!current.virtualKeys?.[id]) {
    return c.json({ error: { message: "Virtual key not found", type: "not_found" } }, 404);
  }
  const nextRestricted =
    typeof body.restricted === "boolean"
      ? body.restricted
      : Array.isArray(body.allowedModels)
        ? Boolean(
            body.allowedModels.map((s) => (typeof s === "string" ? s.trim() : "")).filter(Boolean).length &&
              !body.allowedModels.includes("*"),
          )
        : isVirtualKeyRestricted(current.virtualKeys[id]);
  const normalized = normalizeAllowedModels(body.allowedModels, nextRestricted);
  if (!normalized.ok) {
    return c.json({ error: { message: normalized.message, type: "validation" } }, 400);
  }
  const cfg = await mutateAdminConfig(c.env, (cfg) => {
    const v = cfg.virtualKeys[id];
    if (!v) return;
    if (typeof body.name === "string" && body.name.trim()) v.name = body.name.trim();
    if (typeof body.enabled === "boolean") v.enabled = body.enabled;
    if (typeof body.restricted === "boolean") v.restricted = body.restricted;
    if (Array.isArray(body.allowedModels) || typeof body.restricted === "boolean") {
      v.allowedModels = normalized.allowed;
      if (typeof body.restricted !== "boolean") v.restricted = nextRestricted;
    }
    if ("rpmLimit" in body) v.rpmLimit = limits.limits.rpmLimit;
    if ("dailyBudgetUsd" in body) v.dailyBudgetUsd = limits.limits.dailyBudgetUsd;
    if ("monthlyBudgetUsd" in body) v.monthlyBudgetUsd = limits.limits.monthlyBudgetUsd;
  });
  const v = cfg.virtualKeys[id];
  if (!v) return c.json({ error: { message: "Virtual key not found", type: "not_found" } }, 404);
  return c.json({
    ok: true,
    key: {
      id: v.id,
      name: v.name,
      key: v.id,
      keyPreview: maskSecret(v.id),
      enabled: v.enabled,
      restricted: isVirtualKeyRestricted(v),
      allowedModels: v.allowedModels || [],
      rpmLimit: v.rpmLimit,
      dailyBudgetUsd: v.dailyBudgetUsd,
      monthlyBudgetUsd: v.monthlyBudgetUsd,
    },
  });
});

adminRouter.delete("/virtual-keys/:id", async (c) => {
  const id = c.req.param("id");
  const cfg = await mutateAdminConfig(c.env, (cfg) => {
    delete cfg.virtualKeys[id];
  });
  // The config document can take a while to reach every colo; the revocation
  // record is checked on every request, so the key stops working now. The
  // answer carries the effective state so the caller can confirm it.
  await markVirtualKeyRevoked(c.env, id);
  return c.json({
    ok: true,
    id,
    count: Object.keys(cfg.virtualKeys).length,
    revoked: true,
    listed: Object.prototype.hasOwnProperty.call(cfg.virtualKeys, id),
  });
});

// ---------------------------------------------------------------------------
// Combos
// ---------------------------------------------------------------------------
adminRouter.get("/combos", async (c) => {
  const cfg = c.req.query("fresh") ? await getAdminConfigFresh(c.env) : await getAdminConfig(c.env);
  return c.json({ ok: true, combos: Object.values(cfg.combos || {}) });
});

/** Strategies `POST /combos` accepts (mirrors `ComboConfig["strategy"]`). */
const COMBO_STRATEGIES = new Set<string>(["priority", "round-robin", "p2c", "lowest-cost", "random", "auto-combo"]);

/**
 * Validates the targets of a combo (P2): an unknown provider/model is stored
 * today and only fails at request time, and a weight/priority that is not a
 * positive number breaks the routing strategy (`applyRoutingStrategy`).
 * A target for a provider that exists (built-in or custom) is accepted even
 * when its model catalog is empty — model ids are free text upstream.
 */
function validateComboTargets(
  raw: unknown,
  cfg: Pick<AdminConfig, "customProviders">,
): { ok: true; targets: ComboTarget[] } | { ok: false; message: string } {
  if (raw === undefined) return { ok: true, targets: [] };
  if (!Array.isArray(raw)) return { ok: false, message: "combo targets must be an array." };
  const targets: ComboTarget[] = [];
  for (const [index, item] of raw.entries()) {
    if (!item || typeof item !== "object") {
      return { ok: false, message: `targets[${index}] must be an object {provider, model}.` };
    }
    const target = item as Record<string, unknown>;
    const provider = typeof target.provider === "string" ? normalizeProviderId(target.provider.trim()) : "";
    const model = typeof target.model === "string" ? target.model.trim() : "";
    if (!provider || !model) {
      return { ok: false, message: `targets[${index}] needs a non-empty "provider" and "model".` };
    }
    if (!PROVIDER_REGISTRY[provider] && !cfg.customProviders?.[provider] && !getProviderConfig(provider)) {
      return { ok: false, message: `targets[${index}]: unknown provider "${String(target.provider)}".` };
    }
    const next: ComboTarget = { provider, model };
    for (const field of ["weight", "priority"] as const) {
      if (target[field] === undefined || target[field] === null) continue;
      const value = target[field];
      if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
        return { ok: false, message: `targets[${index}].${field} must be a positive number.` };
      }
      next[field] = value;
    }
    targets.push(next);
  }
  return { ok: true, targets };
}

/** Signals "the combo already exists" from inside a config mutation. */
class ComboConflict extends Error {
  constructor(readonly id: string) {
    super(`combo ${id} already exists`);
    this.name = "ComboConflict";
  }
}

adminRouter.post("/combos", async (c) => {
  const parsed = await readBodyStrict(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as Partial<ComboConfig> & { overwrite?: boolean };
  const rawId = body.id?.trim() || body.name?.trim();
  if (!rawId) return c.json({ error: { message: "Combo ID/Name is required", type: "validation" } }, 400);
  const id = slugifyProviderId(rawId);
  // P0-1: creating a combo whose slug collides with an existing one used to
  // replace it silently (targets lost). The client asks for confirmation and
  // sends `overwrite: true`; anything else is a 409.
  const current = await getAdminConfig(c.env);
  {
    const exists = Boolean(current.combos?.[id]);
    if (exists && body.overwrite !== true) {
      return c.json(
        {
          error: {
            message: `A combo named "${current.combos[id].name || id}" already exists (id "${id}").`,
            type: "conflict",
            code: "combo_exists",
            id,
          },
        },
        409,
      );
    }
  }
  if (body.strategy !== undefined && !COMBO_STRATEGIES.has(String(body.strategy))) {
    return c.json(
      {
        error: {
          message: `Unknown combo strategy "${String(body.strategy)}". Expected one of: ${Array.from(COMBO_STRATEGIES).join(", ")}.`,
          type: "validation",
          code: "invalid_strategy",
        },
      },
      400,
    );
  }
  const targets = validateComboTargets(body.targets, current);
  if (!targets.ok) {
    return c.json({ error: { message: targets.message, type: "validation", code: "invalid_target" } }, 400);
  }
  // The existence check above reads the isolate cache; the authoritative one
  // runs *inside* the mutation (serialised, on the freshly read config) so two
  // creates of the same id cannot both pass and the second overwrites the
  // first. Each start replays the check, so a retry cannot bypass it either.
  // Written from inside the mutation; the closure keeps its declared type.
  const conflictRef: { current: { name?: string } | null } = { current: null };
  // The guard must see a combo written a heartbeat ago on another colo, so it
  // consults the stored document directly as well as the store's copy. (List
  // and delete still read the store: this is the *existence* check only, which
  // failing closed is the safe direction for.)
  const storedDoc = await peekStoredAdminConfig(c.env);
  // The per-combo marker propagates faster than the whole document, so it is
  // the primary existence signal; the document is the fallback.
  const markerExists = await comboMarkerExists(c.env, id);
  const storedExists = markerExists || Boolean(storedDoc?.combos?.[id]);
  if (storedExists && body.overwrite !== true) {
    const existing = storedDoc?.combos?.[id] ?? { name: id };
    return c.json(
      {
        error: {
          message: `A combo named "${existing.name || id}" already exists (id "${id}").`,
          type: "conflict",
          code: "combo_exists",
          id,
          existingId: id,
          overwriteAccepted: false,
        },
      },
      409,
    );
  }
  const cfg = await mutateAdminConfig(
    c.env,
    (cfg) => {
    const existing = cfg.combos[id];
    if (existing && body.overwrite !== true) {
      // Abort the mutation: throwing is the only way out of the callback. The
      // outer handler turns it into the 409 below.
      conflictRef.current = existing;
      throw new ComboConflict(id);
    }
    cfg.combos[id] = {
      id,
      name: body.name?.trim() || id,
      description: body.description?.trim() || "",
      strategy: (body.strategy as ComboConfig["strategy"]) || "priority",
      targets: targets.targets,
      enabled: body.enabled !== false,
      createdAt: existing?.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    },
    // A conflict is final: never retry it on top of another base.
    4,
    { retryOnError: (err) => !(err instanceof ComboConflict) },
  ).catch((err: unknown) => {
    if (err instanceof ComboConflict) return null;
    throw err;
  });
  if (cfg) {
    // Record the marker first (fast propagation), then confirm on a fresh read.
    await markComboCreated(c.env, id);
    await waitForConfig(c.env, (next) => Boolean(next.combos[id]));
  }
  if (!cfg || conflictRef.current) {
    const name = conflictRef.current?.name || id;
    return c.json(
      {
        error: {
          message: `A combo named "${name}" already exists (id "${id}").`,
          type: "conflict",
          code: "combo_exists",
          id,
          existingId: id,
          overwriteAccepted: body.overwrite === true,
        },
      },
      409,
    );
  }
  return c.json(
    {
      ok: true,
      combo: cfg.combos[id],
      // Proof of what this call created: the slug it stored and the total.
      id,
      comboCount: Object.keys(cfg.combos).length,
    },
    200,
    { "Cache-Control": "no-store" },
  );
});

adminRouter.delete("/combos/:id", async (c) => {
  const id = c.req.param("id");
  await deleteCombo(c.env, id);
  // Verify after writing: answer 200 only once a fresh read confirms the combo
  // is gone, so the dashboard's next list cannot show a "deleted" combo (the
  // live DELETE-200-with-no-effect symptom).
  await clearComboMarker(c.env, id);
  const removed = await waitForConfig(c.env, (cfg) => !cfg.combos[id]);
  const cfg = await getAdminConfigFresh(c.env);
  return c.json({
    ok: true,
    id,
    removed: removed && !cfg.combos[id],
    combos: Object.values(cfg.combos),
  });
});

adminRouter.post("/combos/:id/models", async (c) => {
  const id = c.req.param("id");
  const parsed = await readBodyStrict(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as { provider: string; model: string; weight?: number; priority?: number };
  if (!body.provider || !body.model) {
    return c.json({ error: { message: "provider and model are required", type: "validation" } }, 400);
  }
  const before = await getAdminConfig(c.env);
  if (!before.combos?.[id]) {
    return c.json({ error: { message: `Combo "${id}" not found`, type: "not_found", code: "combo_not_found" } }, 404);
  }
  const cfg = await mutateAdminConfig(c.env, (cfg) => {
    if (!cfg.combos[id]) return;
    const already = cfg.combos[id].targets.find((x) => x.provider === body.provider && x.model === body.model);
    if (!already) {
      cfg.combos[id].targets.push({
        provider: body.provider,
        model: body.model,
        weight: body.weight,
        priority: body.priority,
      });
    }
    cfg.combos[id].updatedAt = new Date().toISOString();
  });
  if (!cfg.combos[id]) {
    // Deleted between the read and the mutation: same answer as "missing".
    return c.json({ error: { message: `Combo "${id}" not found`, type: "not_found", code: "combo_not_found" } }, 404);
  }
  return c.json({ ok: true, id, combo: cfg.combos[id] });
});

adminRouter.delete("/combos/:id/models", async (c) => {
  const id = c.req.param("id");
  const parsed = await readBodyStrict(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as { provider: string; model: string };
  if (!body.provider || !body.model) {
    return c.json({ error: { message: "provider and model are required", type: "validation" } }, 400);
  }
  const before = await getAdminConfig(c.env);
  if (!before.combos?.[id]) {
    return c.json({ error: { message: `Combo "${id}" not found`, type: "not_found", code: "combo_not_found" } }, 404);
  }
  const cfg = await mutateAdminConfig(c.env, (cfg) => {
    if (cfg.combos[id]) {
      cfg.combos[id].targets = cfg.combos[id].targets.filter(
        (t) => !(t.provider === body.provider && t.model === body.model)
      );
      cfg.combos[id].updatedAt = new Date().toISOString();
    }
  });
  if (!cfg.combos[id]) {
    return c.json({ error: { message: `Combo "${id}" not found`, type: "not_found", code: "combo_not_found" } }, 404);
  }
  return c.json({ ok: true, id, combo: cfg.combos[id] });
});

const SLOW_COMBO_TEST_PROVIDERS = new Set(["antigravity", "gemini", "nvidia", "huggingface"]);
const SLOW_COMBO_TEST_MODEL_RE = /3\.8|r1|o1|o3/;
const DEFAULT_COMBO_PROBE_TARGETS: ReadonlyArray<{ provider: string; model: string }> = [
  { provider: "gemini", model: "gemini-3.8-flash" },
  { provider: "groq", model: "llama-3.3-70b-versatile" },
  { provider: "cerebras", model: "llama3.3-70b" },
  { provider: "cloudflare-ai", model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" },
];

adminRouter.post("/combos/test", async (c) => {
  const parsed = await readBodyStrict(c, { allowEmpty: true });
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as {
    comboId?: string;
    targets?: Array<{ provider: string; model: string }>;
  };
  const cfg = await getAdminConfigShared(c.env);

  const probeTargets =
    Array.isArray(body.targets) && body.targets.length > 0
      ? body.targets
      : body.comboId && cfg.combos[body.comboId]
        ? cfg.combos[body.comboId].targets
        : DEFAULT_COMBO_PROBE_TARGETS;

  for (const custom of Object.values(cfg.customProviders || {})) {
    if (!custom || typeof custom !== "object" || !custom.baseUrl) continue;
    const cid = normalizeProviderId(custom.id);
    if (!getProviderConfig(cid)) registerCustomProvider(cid, custom as any);
  }

  const results: Array<Awaited<ReturnType<typeof executeDirectProviderTest>>> = [];
  for (const step of probeTargets) {
    const providerCfg = getProviderConfig(step.provider);
    if (!providerCfg) {
      results.push({
        provider: step.provider,
        model: step.model,
        status: 404,
        latency_ms: 0,
        success: false,
        error: "Provider not found",
        classification: "model_not_found",
      });
      continue;
    }

    const { apiKey } = await selectActiveCredential(c.env, step.provider);
    const baseUrl = cfg.providerBaseUrls?.[step.provider] || providerCfg.baseUrl;
    const timeoutMs =
      SLOW_COMBO_TEST_PROVIDERS.has(step.provider) || SLOW_COMBO_TEST_MODEL_RE.test(step.model)
        ? 35_000
        : 20_000;

    results.push(
      await executeDirectProviderTest(c.env, step.provider, apiKey, step.model, timeoutMs, baseUrl),
    );
  }

  return c.json({ ok: true, results });
});

// ---------------------------------------------------------------------------
// Antigravity OAuth config
// ---------------------------------------------------------------------------
adminRouter.get("/antigravity/status", async (c) => {
  const { listAntigravityAccounts } = await import("@/oauth/antigravity");
  const [{ clientId, isConfigured }, accounts] = await Promise.all([
    getAntigravityOAuthCredentials(c.env),
    // Read-only (P2): a status GET must never write KV — accounts whose email
    // is not cached yet resolve it live and leave the stored row untouched.
    listAntigravityAccounts(c.env, { persist: false }),
  ]);
  return c.json({
    ok: true,
    isConfigured,
    hasClientId: Boolean(clientId),
    maskedClientId: maskSecret(clientId),
    hasTokens: accounts.length > 0,
    accountCount: accounts.length,
    accounts,
  });
});

adminRouter.delete("/antigravity/accounts", async (c) => {
  const { removeAntigravityAccounts } = await import("@/oauth/antigravity");
  // Optional body (id / index / all may come from the query string).
  const parsed = await readBodyStrict(c, { allowEmpty: true });
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as {
    index?: number;
    id?: string;
    all?: boolean;
  };
  const qIndex = c.req.query("index");
  const qId = c.req.query("id");
  const qAll = c.req.query("all");

  const index =
    typeof body.index === "number"
      ? body.index
      : qIndex !== undefined && qIndex !== "" && !Number.isNaN(Number(qIndex))
        ? Number(qIndex)
        : undefined;
  const id = body.id?.trim() || qId?.trim() || undefined;
  const all = body.all === true || qAll === "1" || qAll === "true";

  if (!all && index === undefined && !id) {
    return c.json({ error: { message: "Provide id, index, or all=true", type: "validation" } }, 400);
  }

  const result = await removeAntigravityAccounts(c.env, { index, id, all });
  if (!all && result.removed === 0) {
    // Comma-separated ids: each dialect has its own id form (stored id since
    // credentials got ids, token-hash / `idx_N` for legacy rows), and the
    // status list exposes only one. Try the others before answering 404.
    const fallbackIds = id
      ? Array.from(new Set(id.split(",").map((s) => s.trim()).filter(Boolean)))
      : [];
    const fallbackIndexes = fallbackIds
      .map((candidate) => /^idx_(\d+)$/.exec(candidate))
      .filter((m): m is RegExpExecArray => Boolean(m))
      .map((m) => Number(m[1]));
    for (const candidate of fallbackIds) {
      const retry = await removeAntigravityAccounts(c.env, { id: candidate, all: false });
      if (retry.removed > 0) {
        return c.json({
          ok: true,
          removed: retry.removed,
          accountCount: retry.accounts.length,
          accounts: retry.accounts,
          message: "Antigravity account removed.",
        });
      }
    }
    for (const candidateIndex of fallbackIndexes) {
      const retry = await removeAntigravityAccounts(c.env, { index: candidateIndex, all: false });
      if (retry.removed > 0) {
        return c.json({
          ok: true,
          removed: retry.removed,
          accountCount: retry.accounts.length,
          accounts: retry.accounts,
          message: "Antigravity account removed.",
        });
      }
    }
    return c.json({ error: { message: "Antigravity account not found", type: "not_found" } }, 404);
  }

  return c.json({
    ok: true,
    removed: result.removed,
    accountCount: result.accounts.length,
    accounts: result.accounts,
    message: all ? "All Antigravity accounts removed." : "Antigravity account removed.",
  });
});

adminRouter.post("/antigravity/config", async (c) => {
  const parsed = await readBodyStrict(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as { clientId: string; clientSecret: string };
  const clientId = body.clientId?.trim();
  const clientSecret = body.clientSecret?.trim();
  if (!clientId || !clientSecret) {
    return c.json({ error: { message: "Client ID and Client Secret are required", type: "validation" } }, 400);
  }
  const cfg = await mutateAdminConfig(c.env, (cfg) => {
    cfg.antigravityConfig = { clientId, clientSecret, updatedAt: new Date().toISOString() };
  });
  return c.json({
    ok: true,
    message: "Credentials saved to KV OMNI_KEYS.",
    configuredAt: cfg.antigravityConfig?.updatedAt,
  });
});

// ---------------------------------------------------------------------------
// AUTH_TOKEN persisted in KV
// ---------------------------------------------------------------------------
adminRouter.get("/settings/auth-token", async (c) => {
  const cfg = await getAdminConfig(c.env);
  const hasCustomToken = Boolean(cfg.authToken && cfg.authToken.trim());
  return c.json({
    ok: true,
    hasCustomToken,
    preview: hasCustomToken ? maskSecret(cfg.authToken!) : null,
  });
});

adminRouter.put("/settings/auth-token", async (c) => {
  const parsed = await readBodyStrict(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as { token: string };
  const token = body.token?.trim();
  if (!token || token.length < 4) {
    return c.json(
      { error: { message: "Token must be at least 4 characters long.", type: "validation" } },
      400
    );
  }
  await mutateAdminConfig(c.env, (cfg) => {
    cfg.authToken = token;
  });
  return c.json({ ok: true, preview: maskSecret(token) });
});

adminRouter.delete("/settings/auth-token", async (c) => {
  await mutateAdminConfig(c.env, (cfg) => {
    delete cfg.authToken;
  });
  return c.json({ ok: true, message: "Custom KV token removed. Falling back to Worker env AUTH_TOKEN." });
});

// ---------------------------------------------------------------------------
// Gateway runtime settings (routing strategy, output style, pipeline toggles)
// ---------------------------------------------------------------------------
adminRouter.get("/settings", async (c) => {
  const cfg = await getAdminConfig(c.env);
  const gs = cfg.gatewaySettings || {};
  return c.json({
    ok: true,
    settings: {
      defaultRoutingStrategy: gs.defaultRoutingStrategy || c.env.DEFAULT_ROUTING_STRATEGY || "priority",
      defaultOutputStyle: gs.defaultOutputStyle || c.env.DEFAULT_OUTPUT_STYLE || "none",
      enableModalityBridge: gs.enableModalityBridge ?? c.env.ENABLE_MODALITY_BRIDGE !== "false",
      enableContextCompression: gs.enableContextCompression ?? c.env.ENABLE_CONTEXT_COMPRESSION !== "false",
      enableJinaReader: gs.enableJinaReader ?? c.env.ENABLE_JINA_READER !== "false",
      enableMcpServer: gs.enableMcpServer ?? c.env.ENABLE_MCP_SERVER === "true",
      enableQuotaSharing: gs.enableQuotaSharing ?? c.env.ENABLE_QUOTA_SHARING === "true",
      enableCircuitBreaker: gs.enableCircuitBreaker ?? true,
      disabledCircuitProviders: gs.disabledCircuitProviders || [],
      proxyRelayUrl: gs.proxyRelayUrl || "",
    },
  });
});

const GATEWAY_STRATEGIES = new Set([
  "priority",
  "round-robin",
  "p2c",
  "lowest-cost",
  "random",
  "auto-combo",
]);

/** Mirrors the `OutputStyle` union in src/types/provider.ts. */
const GATEWAY_OUTPUT_STYLES = new Set([
  "none",
  "concise",
  "yagni",
  "ponytail",
  "action-first",
]);

adminRouter.patch("/settings", async (c) => {
  const parsed = await readBodyStrict(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as Partial<GatewaySettings>;
  if (body.defaultRoutingStrategy !== undefined) {
    const strategy = String(body.defaultRoutingStrategy || "").trim();
    if (!GATEWAY_STRATEGIES.has(strategy)) {
      return c.json(
        { error: { message: `defaultRoutingStrategy must be one of: ${[...GATEWAY_STRATEGIES].join(", ")}.`, type: "validation" } },
        400,
      );
    }
  }
  if (body.defaultOutputStyle !== undefined) {
    const style = String(body.defaultOutputStyle ?? "").trim();
    if (!GATEWAY_OUTPUT_STYLES.has(style)) {
      return c.json(
        {
          error: {
            message: `defaultOutputStyle must be one of: ${[...GATEWAY_OUTPUT_STYLES].join(", ")}.`,
            type: "validation",
          },
        },
        400,
      );
    }
  }
  if (body.proxyRelayUrl !== undefined && body.proxyRelayUrl !== null) {
    if (typeof body.proxyRelayUrl !== "string") {
      return c.json({ error: { message: "proxyRelayUrl must be a string.", type: "validation" } }, 400);
    }
    const relay = body.proxyRelayUrl.trim();
    if (relay && !isValidProxyUrl(relay)) {
      return c.json(
        {
          error: {
            message: "Invalid relay URL. Use the Node relay endpoint, e.g. https://relay.example.com/?url={url}",
            type: "validation",
          },
        },
        400,
      );
    }
  }
  if (body.disabledCircuitProviders !== undefined && !Array.isArray(body.disabledCircuitProviders)) {
    return c.json({ error: { message: "disabledCircuitProviders must be an array of provider ids.", type: "validation" } }, 400);
  }
  const cfg = await mutateAdminConfig(c.env, (cfg) => {
    cfg.gatewaySettings = {
      ...(cfg.gatewaySettings || {}),
      ...(body.defaultRoutingStrategy !== undefined ? { defaultRoutingStrategy: String(body.defaultRoutingStrategy).trim() } : {}),
      ...(body.defaultOutputStyle !== undefined ? { defaultOutputStyle: String(body.defaultOutputStyle).trim() } : {}),
      ...(typeof body.enableModalityBridge === "boolean" ? { enableModalityBridge: body.enableModalityBridge } : {}),
      ...(typeof body.enableContextCompression === "boolean"
        ? { enableContextCompression: body.enableContextCompression }
        : {}),
      ...(typeof body.enableJinaReader === "boolean" ? { enableJinaReader: body.enableJinaReader } : {}),
      ...(typeof body.enableMcpServer === "boolean" ? { enableMcpServer: body.enableMcpServer } : {}),
      ...(typeof body.enableQuotaSharing === "boolean" ? { enableQuotaSharing: body.enableQuotaSharing } : {}),
      ...(typeof body.enableCircuitBreaker === "boolean"
        ? { enableCircuitBreaker: body.enableCircuitBreaker }
        : {}),
      ...(Array.isArray(body.disabledCircuitProviders)
        ? { disabledCircuitProviders: body.disabledCircuitProviders.map((p) => normalizeProviderId(p)) }
        : {}),
      ...(typeof body.proxyRelayUrl === "string" ? { proxyRelayUrl: body.proxyRelayUrl.trim() } : {}),
    };
  });
  return c.json({ ok: true, settings: cfg.gatewaySettings });
});

// ---------------------------------------------------------------------------
// Usage & Circuit Breakers
// ---------------------------------------------------------------------------
adminRouter.get("/usage", async (c) => {
  // Land any pending delta of THIS isolate before reading (the same rule
  // /virtual-keys already follows).
  await flushPendingUsage(c.env).catch(() => {});
  const cfg = await getAdminConfigShared(c.env);
  // Query by principal id, exactly as `GET /usage/:keyId` does: a virtual
  // key's usage is stored under its id (the key itself), so any other form
  // (a masked preview, a name) would always read back null.
  const principals = [
    { id: "master", name: "Master Token" },
    ...Object.entries(cfg.virtualKeys || {}).map(([id, vk]) => ({ id: vk.id || id, name: vk.name || id })),
  ];
  // When D1 is bound, read all principals in ONE SQL query instead of N queries;
  // fall back to per-principal settled reads on error or KV backend.
  let batched: Map<string, { daily: any; monthly: any }> | null = null;
  if (c.env.USAGE_DB ?? c.env.DB) {
    batched = await getAllUsageSummaries(c.env, principals.map((p) => p.id)).catch(() => null);
  }
  // One unreadable key must not blank the whole usage page: every key is
  // settled on its own and carries its own `error` (P2).
  const summaries = await Promise.all(
    principals.map(async (p) => {
      try {
        const usage = batched?.get(p.id) ?? (await getUsageSummary(c.env, p.id));
        return {
          id: p.id,
          name: p.name,
          keyPreview: p.id === "master" ? "master" : maskSecret(p.id),
          ...usage,
        };
      } catch (err) {
        return {
          id: p.id,
          name: p.name,
          keyPreview: p.id === "master" ? "master" : maskSecret(p.id),
          daily: null,
          monthly: null,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }),
  );
  return c.json({ ok: true, summaries });
});

adminRouter.get("/usage/:keyId", async (c) => {
  await flushPendingUsage(c.env).catch(() => {});
  const keyId = c.req.param("keyId");
  if (c.req.query("debug")) {
    // Diagnostic mode: every key consulted, what each one contributed, the
    // isolate's own floor and the merged total. Answers "the count did not move
    // — is the key missing, or is the read wrong?" in one call.
    const detail = await inspectUsage(c.env, keyId);
    const usage = await getUsageSummary(c.env, keyId);
    return c.json({ keyId, debug: true, detail, summary: usage }, 200, { "Cache-Control": "no-store" });
  }
  const usage = await getUsageSummary(c.env, keyId);
  return c.json({ keyId, ...usage });
});

adminRouter.get("/circuits", async (c) => {
  const cfg = await getAdminConfig(c.env);
  const globalEnabled = cfg.gatewaySettings?.enableCircuitBreaker !== false;
  const disabledSet = new Set(cfg.gatewaySettings?.disabledCircuitProviders || []);
  const providers = Array.from(
    new Set([...Object.keys(PROVIDER_REGISTRY), ...Object.keys(cfg.customProviders || {})])
  );
  const results = await Promise.all(
    providers.map(async (p) => ({
      provider: p,
      enabled: globalEnabled && !disabledSet.has(p),
      ...(await getCircuitStatus(c.env, p)),
    }))
  );
  return c.json({ ok: true, globalEnabled, circuits: results });
});

adminRouter.post("/circuits/toggle", async (c) => {
  const parsed = await readBodyStrict(c, { allowEmpty: true });
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as { enabled?: boolean };
  const before = await getAdminConfig(c.env);
  const wasEnabled = before.gatewaySettings?.enableCircuitBreaker !== false;
  const cfg = await mutateAdminConfig(c.env, (mut) => {
    const current = mut.gatewaySettings?.enableCircuitBreaker !== false;
    const next = typeof body.enabled === "boolean" ? body.enabled : !current;
    mut.gatewaySettings = {
      ...(mut.gatewaySettings || {}),
      enableCircuitBreaker: next,
    };
  });
  const globalEnabled = cfg.gatewaySettings?.enableCircuitBreaker !== false;
  // OFF → ON: drop every stored trip, so a provider that failed while the
  // breaker was off is re-checked instead of being muted by a stale trip
  // (the per-provider toggle already resets on disable).
  if (globalEnabled && !wasEnabled) {
    const providers = Array.from(
      new Set([...Object.keys(PROVIDER_REGISTRY), ...Object.keys(cfg.customProviders || {})]),
    );
    await Promise.allSettled(providers.map((p) => resetCircuit(c.env, p)));
  }
  return c.json({ ok: true, globalEnabled });
});

adminRouter.post("/circuits/:provider/toggle", async (c) => {
  const provider = normalizeProviderId(c.req.param("provider"));
  const parsed = await readBodyStrict(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as { enabled?: boolean };
  const cfg = await mutateAdminConfig(c.env, (mut) => {
    const list = new Set(mut.gatewaySettings?.disabledCircuitProviders || []);
    const currentlyEnabled = !list.has(provider);
    const next = typeof body.enabled === "boolean" ? body.enabled : !currentlyEnabled;
    if (next) list.delete(provider);
    else list.add(provider);
    mut.gatewaySettings = {
      ...(mut.gatewaySettings || {}),
      disabledCircuitProviders: Array.from(list),
    };
  });
  const disabledSet = new Set(cfg.gatewaySettings?.disabledCircuitProviders || []);
  const enabled = (cfg.gatewaySettings?.enableCircuitBreaker !== false) && !disabledSet.has(provider);
  if (!enabled) {
    await resetCircuit(c.env, provider);
  }
  return c.json({ ok: true, provider, enabled, ...(await getCircuitStatus(c.env, provider)) });
});

adminRouter.post("/circuits/:provider/reset", async (c) => {
  const provider = normalizeProviderId(c.req.param("provider"));
  await resetCircuit(c.env, provider);
  return c.json({ ok: true, provider, ...(await getCircuitStatus(c.env, provider)) });
});

// ---------------------------------------------------------------------------
// Quota Tracker
// ---------------------------------------------------------------------------
adminRouter.get("/quotas", async (c) => {
  // P1-C6: list + live-probe behind one cache, a concurrency cap and a total
  // deadline. Live-probing every key on every call (up to 3 chained upstream
  // requests per Antigravity account) used to be unbounded work for a polled
  // endpoint.
  const result = await listAndProbeQuotas(c.env, { concurrency: 4, deadlineMs: 12_000 });
  return c.json({
    ok: true,
    connections: result.connections,
    unsupported: result.unsupported,
    timedOut: result.timedOut,
  });
});

adminRouter.post("/quotas/fetch", async (c) => {
  const parsed = await readBodyStrict(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body as {
    provider?: string;
    index?: number;
    id?: string;
    refresh?: boolean;
  };
  const provider = body.provider?.trim();
  if (!provider) {
    return c.json({ error: { message: "provider is required", type: "validation" } }, 400);
  }
  // Manual card refresh: `force` bypasses the cache; the default reuses it.
  const result = await fetchConnectionQuotaCached(
    c.env,
    provider,
    { index: body.index, id: body.id },
    { force: body.refresh === true },
  );
  return c.json({ ok: true, ...result });
});

export default adminRouter;
