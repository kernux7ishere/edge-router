import { Hono } from "hono";
import { PROVIDER_REGISTRY, getProviderConfig } from "@/config/providers";
import {
  getAdminConfig,
  mutateAdminConfig,
  deleteCombo,
  slugifyProviderId,
  appendProviderKeys,
  appendProviderCredentials,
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
  type GatewaySettings,
  type ProxyStrategy,
  type AdminSearchConfig,
  type AdminConfig,
} from "./store";
import { extractBearer, resolvePrincipal, unauthorized, maskSecret } from "./auth";
import { getProviderCredentials, markKeyRateLimited, selectActiveCredential } from "@/routing/keyPool";
import type { EnvBindings } from "@/types/provider";
import { getUsageSummary } from "@/routing/costTracker";
import { getCircuitStatus, resetCircuit } from "@/routing/circuitBreaker";
import { getStaticCatalog, listAllAvailableModels } from "@/config/modelRegistry";
import { normalizeProviderId } from "@/config/providerAliases";
import {
  SEARCH_PROVIDERS,
  SEARCH_PROVIDER_ORDER,
  isSearchProviderId,
  getSearchProviderDefinition,
} from "@/config/searchProviders";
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
import { fetchConnectionQuota, listQuotaConnections, partitionQuotaConnections } from "./quotaTracker";
import { getSearchProviderBaseUrl } from "@/search/providers";
import {
  compileProviderModels,
  removeCompiledModels,
  canonOf,
  providerModelList,
  routeTargetsFor,
  setModelOverride,
  syncModelsBatch,
} from "./modelRoutes";
import {
  discoverAndStoreProviderIcon,
  removeStoredProviderIcon,
} from "./providerIcons";

export { classifyError, executeDirectProviderTest };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const adminRouter = new Hono<{ Bindings: EnvBindings; Variables: any }>();

// Admin auth middleware — fail-closed, requires master AUTH_TOKEN
adminRouter.use("*", async (c, next) => {
  const token = extractBearer(c);
  const principal = await resolvePrincipal(c, token);
  if (!principal || principal.kind !== "master") {
    return unauthorized();
  }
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
        hasCustomEndpoint: Boolean(cfg.providerBaseUrls?.[id] || (id === "searxng" && cfg.searchConfig?.searxngUrl)),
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

async function buildConfigResponse(c: any) {
  const cfg = await getAdminConfig(c.env);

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
      const customBaseUrl =
        cfg.providerBaseUrls?.[id] || undefined;
      const effectiveBaseUrl = customBaseUrl || staticCfg.baseUrl || "";
      return {
        id,
        name: staticCfg.name,
        isBuiltIn: true,
        enabled: state,
        keyStrategy: cfg.providerSettings?.[id]?.keyStrategy ?? "priority",
        baseUrl: effectiveBaseUrl,
        defaultBaseUrl: staticCfg.baseUrl || "",
        hasCustomEndpoint: Boolean(customBaseUrl),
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
    proxyAssignments: cfg.proxyAssignments || {},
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
  const body = (await readBody(c)) as { enabled?: boolean };
  const enabled = typeof body.enabled === "boolean" ? body.enabled : undefined;
  const cfg = await mutateAdminConfig(c.env, (cfg) => {
    const known = PROVIDER_REGISTRY[id] || cfg.customProviders[id] || isSearchProviderId(id);
    const current = cfg.providerStates[id]?.enabled ?? (known ? true : false);
    cfg.providerStates[id] = { enabled: enabled ?? !current };
  });
  if (cfg.providerStates[id]?.enabled === false) {
    const all = routeTargetsFor(cfg, id).allModels.map((modelId) => ({ providerId: id, modelId }));
    await removeCompiled(c.env, all);
  } else {
    await compileProvider(c.env, cfg, id, { useDict: false });
  }
  return c.json({ ok: true, id, providerStates: cfg.providerStates });
});

const KEY_STRATEGIES = new Set(["priority", "round-robin", "random", "least-used"]);

adminRouter.post("/providers/:id/key-strategy", async (c) => {
  const id = normalizeProviderId(c.req.param("id"));
  const body = (await readBody(c)) as { strategy?: string };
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
  const body = (await readBody(c)) as { baseUrl?: string };
  const rawUrl = (body.baseUrl || "").trim();
  const cfg = await setProviderBaseUrl(c.env, id, rawUrl);
  const staticCfg = PROVIDER_REGISTRY[id];
  const effectiveBaseUrl =
    cfg.providerBaseUrls?.[id] ||
    staticCfg?.baseUrl ||
    SEARCH_PROVIDERS[id]?.defaultBaseUrl ||
    "";
  return c.json({
    ok: true,
    id,
    baseUrl: effectiveBaseUrl,
    hasCustomEndpoint: Boolean(cfg.providerBaseUrls?.[id]),
  });
});

adminRouter.delete("/providers/:id/endpoint", async (c) => {
  const id = normalizeProviderId(c.req.param("id"));
  await setProviderBaseUrl(c.env, id, undefined);
  const staticCfg = PROVIDER_REGISTRY[id];
  return c.json({
    ok: true,
    id,
    baseUrl: staticCfg?.baseUrl || SEARCH_PROVIDERS[id]?.defaultBaseUrl || "",
    hasCustomEndpoint: false,
  });
});

adminRouter.post("/providers/:id/proxy", async (c) => {
  const id = normalizeProviderId(c.req.param("id"));
  const body = (await readBody(c)) as { proxyUrl?: string };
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
    assignments: cfg.proxyAssignments || {},
  });
});

interface ProxyPoolBody {
  name?: string;
  enabled?: boolean;
  entries?: Array<{ id?: string; url?: string; label?: string; enabled?: boolean }>;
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
  return {
    pool: {
      name,
      enabled: body.enabled,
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
  const body = (await readBody(c)) as ProxyPoolBody;
  const parsed = parseProxyPoolBody(body);
  if (!parsed.pool) {
    return c.json({ error: { message: parsed.error, type: "validation" } }, 400);
  }
  const pool = await upsertProxyPool(c.env, parsed.pool);
  return c.json({ ok: true, pool });
});

adminRouter.put("/proxy-pools/:id", async (c) => {
  const id = c.req.param("id");
  const cfg = await getAdminConfig(c.env);
  if (!cfg.proxyPools?.[id]) {
    return c.json({ error: { message: "Proxy pool not found", type: "not_found" } }, 404);
  }
  const body = (await readBody(c)) as ProxyPoolBody;
  const parsed = parseProxyPoolBody(body);
  if (!parsed.pool) {
    return c.json({ error: { message: parsed.error, type: "validation" } }, 400);
  }
  const pool = await upsertProxyPool(c.env, { ...parsed.pool, id });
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
  const body = (await readBody(c)) as { enabled?: boolean };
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
  });
  return c.json({ ok: true, pool });
});

adminRouter.post("/proxy-pools/:id/probe", async (c) => {
  const id = c.req.param("id");
  const body = (await readBody(c)) as { entryId?: string };
  const cfg = await getAdminConfig(c.env);
  const pool = cfg.proxyPools?.[id];
  if (!pool) {
    return c.json({ error: { message: "Proxy pool not found", type: "not_found" } }, 404);
  }
  const entry = (pool.entries || []).find((item) => item.id === body.entryId) ||
    (pool.entries || []).find((item) => item.enabled !== false && item.url);
  if (!entry) {
    return c.json({ error: { message: "No proxy entry to test", type: "validation" } }, 400);
  }
  const relayUrl = cfg.gatewaySettings?.proxyRelayUrl || cfg.providerProxyUrls?.["gemini"] || "";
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
  const body = (await readBody(c)) as {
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
  const body = (await readBody(c)) as { relayUrl?: string };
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
  options: { useDict?: boolean; reclassify?: boolean; forceDict?: boolean } = {},
): Promise<{ ok: boolean; routes?: number; lists?: number; error?: string }> {
  try {
    const result = await compileProviderModels(env, cfg, providerId, options);
    await bustModelCaches();
    return result ? { ok: true, routes: result.routesWritten, lists: result.listsWritten.length } : { ok: true };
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

/**
 * Parses a JSON body, never throwing: a truncated or empty POST (double click,
 * aborted fetch) must answer 400 with a reason, not Hono's text/plain 500
 * ("Internal Server Error") that the dashboard can only show as "HTTP 500".
 */
async function readBody(c: any): Promise<Record<string, any>> {
  try {
    const parsed = await c.req.json();
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

adminRouter.post("/providers", async (c) => {
  const body = (await readBody(c)) as Partial<CustomProvider>;
  const name = body.name?.trim();
  const baseUrl = body.baseUrl?.trim();
  if (!name || !baseUrl) {
    return c.json({ error: { message: "name and baseUrl are required", type: "validation" } }, 400);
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

  return c.json({
    ok: true,
    id,
    provider: { ...cfg.customProviders[id], apiKeys: apiKeys.map(maskSecret), iconUpdatedAt },
  });
});

adminRouter.post("/providers/:id/icon", async (c) => {
  const id = normalizeProviderId(c.req.param("id"));
  const body = (await readBody(c)) as { iconUrl?: string };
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
  const existing = (await getAdminConfig(c.env)).customProviders[id];
  if (!existing) return c.json({ error: { message: "Provider not found", type: "not_found" } }, 404);
  const cfg = await mutateAdminConfig(c.env, (cfg) => {
    delete cfg.customProviders[id];
  });
  await removeProviderKeys(c.env, id, await getCustomProviderKeys(c.env, id));
  return c.json({ ok: true, id, customProviders: cfg.customProviders });
});

adminRouter.post("/providers/:id/keys", async (c) => {
  const id = normalizeProviderId(c.req.param("id"));
  const body = (await readBody(c)) as {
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
  const body = (await readBody(c)) as {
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
  const body = (await readBody(c)) as {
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
    if (discovery.error && /\b(400|401|403)\b/.test(discovery.error)) {
      return c.json({ ok: true, valid: false, error: discovery.error });
    }
  }

  const fallbackModel =
    body.model?.trim() ||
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
  const valid = testRes.success;
  return c.json({
    ok: true,
    valid,
    error: valid ? null : testRes.error || `Validation failed (HTTP ${testRes.status})`,
  });
});

adminRouter.delete("/providers/:id/keys", async (c) => {
  const id = normalizeProviderId(c.req.param("id"));
  const body = (await readBody(c)) as { keys?: string[]; index?: number };
  let remaining: string[];
  if (typeof body.index === "number" && Number.isInteger(body.index) && body.index >= 0) {
    remaining = await removeProviderKeyByIndex(c.env, id, body.index);
  } else if (!body.keys || body.keys.length === 0) {
    await setStoredProviderCredentials(c.env, id, []);
    remaining = [];
  } else {
    remaining = await removeProviderKeys(c.env, id, body.keys);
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
  const body = (await readBody(c)) as { model?: string; models?: string[] };
  const rawModelsToAdd = (body.models && Array.isArray(body.models) ? body.models : [body.model])
    .map((m) => m?.trim())
    .filter((m): m is string => Boolean(m));
  if (rawModelsToAdd.length === 0) {
    return c.json({ error: { message: "Model name is required", type: "validation" } }, 400);
  }

  const staticModels = new Set([
    ...(getStaticCatalog(id) || []),
    ...(PROVIDER_REGISTRY[id]?.models || []),
  ]);
  const modelsToAdd = rawModelsToAdd.filter((m) => !staticModels.has(m));

  const cfg = await mutateAdminConfig(c.env, (cfg) => {
    if (!cfg.removedModels) cfg.removedModels = {};
    if (cfg.removedModels[id]) {
      cfg.removedModels[id] = cfg.removedModels[id].filter((m) => !rawModelsToAdd.includes(m));
    }
    if (modelsToAdd.length > 0) {
      if (cfg.customProviders[id]) {
        const list = cfg.customProviders[id].models;
        for (const model of modelsToAdd) {
          if (!list.includes(model)) list.push(model);
        }
      } else {
        cfg.customModels[id] = Array.from(new Set([...(cfg.customModels[id] || []), ...modelsToAdd]));
      }
    }
    for (const model of rawModelsToAdd) {
      const mk = id + "/" + model;
      cfg.modelStates[mk] = { enabled: true };
    }
  });
  // Write path: classify the new ids and compile their route/group/list rows.
  const compiled = await compileProvider(c.env, cfg, id, { useDict: true });
  return c.json({
    ok: true,
    id,
    models: modelsToAdd,
    ignoredStaticModelsCount: rawModelsToAdd.length - modelsToAdd.length,
    customModels: cfg.customModels,
    customProviders: cfg.customProviders,
    compiled: compiled ?? { ok: false },
  });
});

adminRouter.post("/providers/:id/fetch-models", async (c) => {
  const id = normalizeProviderId(c.req.param("id"));
  const body = (await readBody(c)) as {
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
      for (const key of Object.keys(mut.modelStates)) {
        if (key.startsWith(prefix)) {
          const modelName = key.slice(prefix.length);
          if (!upstreamSet.has(modelName)) {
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

adminRouter.post("/providers/:id/test-models", async (c) => {
  const id = normalizeProviderId(c.req.param("id"));
  const body = (await readBody(c)) as {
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

  const testOne = async (model: string) => {
    let usableCredentials = providerCredentials;
    let result: Awaited<ReturnType<typeof executeDirectProviderTest>> | undefined;
    let limitedKey = "";
    for (let keyIndex = 0; keyIndex < Math.max(usableCredentials.length, 1); keyIndex++) {
      const currentKey = usableCredentials[keyIndex]?.apiKey || apiKey;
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
        if (currentKey) await markKeyRateLimited(c.env, currentKey, 60);
      }
      if (keyIndex + 1 < usableCredentials.length) continue;
      if (!isTransientRetryable) break;
      await new Promise((resolve) => setTimeout(resolve, id === "pollinations" ? 2500 : 1000));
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
    if (result?.status === 429 && limitedKey && usableCredentials.length > 1) {
      usableCredentials = usableCredentials.filter((entry) => entry.apiKey !== limitedKey);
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
      const worker = async () => {
        for (;;) {
          const index = next++;
          if (index >= targetModels.length) return;
          const model = targetModels[index];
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
        send({ type: "done", skipped });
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
  const body = (await readBody(c)) as { model: string };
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
  const body = (await readBody(c)) as { provider: string; model: string };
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
  const body = (await readBody(c)) as { provider: string; model: string; enabled?: boolean };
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
  if (cfg.modelStates[mk].enabled) {
    await compileProvider(c.env, cfg, provider, { useDict: false });
  } else {
    await removeCompiled(c.env, [target]);
  }
  return c.json({ ok: true, provider, model, enabled: cfg.modelStates[mk].enabled });
});

/**
 * Batch counterpart of `/models/toggle` (used by "Disable failed models"): one
 * config write and one compile/remove pass for the whole list, instead of
 * N requests × (config read-modify-write + compile).
 */
adminRouter.post("/models/toggle-batch", async (c) => {
  const body = (await readBody(c)) as { provider: string; models?: string[]; enabled?: boolean };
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
  await removeCompiledModels(
    c.env,
    disabledNow.map((modelId) => ({ providerId: provider, modelId })),
  );
  return c.json({
    ok: true,
    provider,
    disabled: disabledNow,
    models: models.map((model) => ({ model, enabled: states[model] })),
    compiled: compiled ?? { ok: false },
  });
});

// ---------------------------------------------------------------------------
// Compiled model routes — batch sync + reclassify (Phase 3 write path)
// ---------------------------------------------------------------------------
adminRouter.post("/models/sync", async (c) => {
  const body = (await readBody(c)) as {
    provider?: string;
    cursor?: number;
  };
  const providerId = body.provider ? normalizeProviderId(body.provider) : undefined;
  const cfg = await getAdminConfig(c.env);
  const result = await syncModelsBatch(c.env, cfg, providerId, body.cursor, { useDict: true });
  if (!result) {
    return c.json({ ok: false, error: "Model route store (OMNI_KEYS) is not configured", processed: 0, nextCursor: null }, 503);
  }
  return c.json({ ok: true, ...result });
});

adminRouter.post("/models/reclassify", async (c) => {
  const body = (await readBody(c)) as { provider?: string; cursor?: number; forceDict?: boolean };
  const providerId = body.provider ? normalizeProviderId(body.provider) : undefined;
  const cfg = await getAdminConfig(c.env);
  // Re-classify family/default-grade entries with the current rules.
  const result = await syncModelsBatch(c.env, cfg, providerId, body.cursor, {
    useDict: true,
    forceDict: body.forceDict === true,
    reclassify: true,
  });
  if (!result) {
    return c.json({ ok: false, error: "Model route store (OMNI_KEYS) is not configured", processed: 0, nextCursor: null }, 503);
  }
  return c.json({ ok: true, reclassified: true, ...result });
});

adminRouter.put("/models/override", async (c) => {
  const body = (await readBody(c)) as {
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
): Promise<Record<string, string>> {
  const out: Record<string, string> = {
    engine: cfg.searchConfig.activeProvider || "auto",
    activeProvider: cfg.searchConfig.activeProvider || "auto",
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
  return c.json({
    ok: true,
    activeProvider,
    order: SEARCH_PROVIDER_ORDER,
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
  const body = (await readBody(c)) as Record<string, string>;
  const activeProvider = body.engine || body.activeProvider;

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
    cfg.searchConfig = {
      ...cfg.searchConfig,
      activeProvider: (activeProvider || cfg.searchConfig?.activeProvider || "auto") as any,
    };
    if (body.searxngUrl !== undefined) {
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
  const body = (await readBody(c)) as { query: string; provider?: string };
  if (!body.query) return c.json({ error: "query is required" }, 400);
  try {
    const rr = await dispatchSearch({ query: body.query, provider: body.provider as any }, c.env);
    return c.json({ ok: true, engine: rr.provider, took_ms: rr.took_ms, results: rr.results || [], total_results: rr.total_results });
  } catch (err: unknown) {
    return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

// ---------------------------------------------------------------------------
// Virtual keys — protected by master AUTH_TOKEN
// ---------------------------------------------------------------------------
function isVirtualKeyRestricted(vk: { restricted?: boolean; allowedModels?: string[] }): boolean {
  if (typeof vk.restricted === "boolean") return vk.restricted;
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
  const cfg = await getAdminConfig(c.env);
  return c.json({
    keys: Object.values(cfg.virtualKeys || {}).map((vk) => ({
      id: vk.id,
      name: vk.name,
      key: vk.id,
      keyPreview: maskSecret(vk.id),
      createdAt: vk.createdAt,
      requestsCount: vk.totalRequests || 0,
      lastUsedAt: vk.lastUsedAt,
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
adminRouter.post("/virtual-keys", async (c) => {
  const body = (await readBody(c)) as {
    name?: string;
    restricted?: boolean;
    allowedModels?: string[];
    rpmLimit?: number;
    dailyBudgetUsd?: number;
    monthlyBudgetUsd?: number;
  };
  const name = body.name?.trim() || "EdgeRouter Client";
  const keyId = "sk-" + crypto.randomUUID().replace(/-/g, "").slice(0, 24);
  const hasExplicitRestricted = typeof body.restricted === "boolean";
  const restricted = hasExplicitRestricted
    ? Boolean(body.restricted)
    : Boolean(body.allowedModels?.length && !body.allowedModels.includes("*"));
  const allowed = restricted
    ? Array.isArray(body.allowedModels)
      ? body.allowedModels.map((s) => s.trim()).filter(Boolean)
      : []
    : body.allowedModels?.length
      ? body.allowedModels
      : ["*"];
  const createdAt = new Date().toISOString();
  await mutateAdminConfig(c.env, (cfg) => {
    cfg.virtualKeys[keyId] = {
      id: keyId,
      name,
      createdAt,
      restricted,
      allowedModels: allowed,
      rpmLimit: body.rpmLimit,
      dailyBudgetUsd: body.dailyBudgetUsd,
      monthlyBudgetUsd: body.monthlyBudgetUsd,
      totalRequests: 0,
      enabled: true,
    };
  });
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
      rpmLimit: body.rpmLimit,
      dailyBudgetUsd: body.dailyBudgetUsd,
      monthlyBudgetUsd: body.monthlyBudgetUsd,
      enabled: true,
    },
  });
});

adminRouter.patch("/virtual-keys/:id", async (c) => {
  const id = c.req.param("id");
  const body = (await readBody(c)) as {
    name?: string;
    enabled?: boolean;
    restricted?: boolean;
    allowedModels?: string[];
    rpmLimit?: number | null;
    dailyBudgetUsd?: number | null;
    monthlyBudgetUsd?: number | null;
  };
  const cfg = await mutateAdminConfig(c.env, (cfg) => {
    const v = cfg.virtualKeys[id];
    if (!v) return;
    if (typeof body.name === "string" && body.name.trim()) v.name = body.name.trim();
    if (typeof body.enabled === "boolean") v.enabled = body.enabled;
    if (typeof body.restricted === "boolean") v.restricted = body.restricted;
    if (Array.isArray(body.allowedModels)) {
      v.allowedModels = body.allowedModels.map((s) => s.trim()).filter(Boolean);
      if (typeof body.restricted !== "boolean") {
        v.restricted = v.allowedModels.length > 0 && !v.allowedModels.includes("*");
      }
    }
    if (body.rpmLimit !== undefined) v.rpmLimit = body.rpmLimit ?? undefined;
    if (body.dailyBudgetUsd !== undefined) v.dailyBudgetUsd = body.dailyBudgetUsd ?? undefined;
    if (body.monthlyBudgetUsd !== undefined) v.monthlyBudgetUsd = body.monthlyBudgetUsd ?? undefined;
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
  return c.json({ ok: true, id, count: Object.keys(cfg.virtualKeys).length });
});

// ---------------------------------------------------------------------------
// Combos
// ---------------------------------------------------------------------------
adminRouter.get("/combos", async (c) => {
  const cfg = await getAdminConfig(c.env);
  return c.json({ ok: true, combos: Object.values(cfg.combos || {}) });
});

adminRouter.post("/combos", async (c) => {
  const body = (await readBody(c)) as Partial<ComboConfig> & { overwrite?: boolean };
  const rawId = body.id?.trim() || body.name?.trim();
  if (!rawId) return c.json({ error: { message: "Combo ID/Name is required", type: "validation" } }, 400);
  const id = slugifyProviderId(rawId);
  // P0-1: creating a combo whose slug collides with an existing one used to
  // replace it silently (targets lost). The client asks for confirmation and
  // sends `overwrite: true`; anything else is a 409.
  {
    const current = await getAdminConfig(c.env);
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
  const cfg = await mutateAdminConfig(c.env, (cfg) => {
    const existing = cfg.combos[id];
    cfg.combos[id] = {
      id,
      name: body.name?.trim() || id,
      description: body.description?.trim() || "",
      strategy: body.strategy || "priority",
      targets: Array.isArray(body.targets) ? body.targets : [],
      enabled: body.enabled !== false,
      createdAt: existing?.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    cfg._deletedDefaultCombos = cfg._deletedDefaultCombos.filter((d) => d !== id);
  });
  return c.json({ ok: true, combo: cfg.combos[id] });
});

adminRouter.delete("/combos/:id", async (c) => {
  const id = c.req.param("id");
  await deleteCombo(c.env, id);
  const cfg = await getAdminConfig(c.env);
  return c.json({ ok: true, id, combos: Object.values(cfg.combos) });
});

adminRouter.post("/combos/:id/models", async (c) => {
  const id = c.req.param("id");
  const body = (await readBody(c)) as { provider: string; model: string; weight?: number; priority?: number };
  if (!body.provider || !body.model) {
    return c.json({ error: { message: "provider and model are required", type: "validation" } }, 400);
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
  return c.json({ ok: true, id, combo: cfg.combos[id] });
});

adminRouter.delete("/combos/:id/models", async (c) => {
  const id = c.req.param("id");
  const body = (await readBody(c)) as { provider: string; model: string };
  if (!body.provider || !body.model) {
    return c.json({ error: { message: "provider and model are required", type: "validation" } }, 400);
  }
  const cfg = await mutateAdminConfig(c.env, (cfg) => {
    if (cfg.combos[id]) {
      cfg.combos[id].targets = cfg.combos[id].targets.filter(
        (t) => !(t.provider === body.provider && t.model === body.model)
      );
      cfg.combos[id].updatedAt = new Date().toISOString();
    }
  });
  return c.json({ ok: true, id, combo: cfg.combos[id] });
});

adminRouter.post("/combos/test", async (c) => {
  const body = (await readBody(c)) as {
    comboId?: string;
    targets?: Array<{ provider: string; model: string }>;
  };
  const cfg = await getAdminConfig(c.env);
  let targets: Array<{ provider: string; model: string }>;

  if (body.targets && Array.isArray(body.targets) && body.targets.length > 0) {
    targets = body.targets;
  } else if (body.comboId && cfg.combos[body.comboId]) {
    targets = cfg.combos[body.comboId].targets;
  } else {
    targets = [
      { provider: "gemini", model: "gemini-3.8-flash" },
      { provider: "groq", model: "llama-3.3-70b-versatile" },
      { provider: "cerebras", model: "llama3.3-70b" },
      { provider: "cloudflare-ai", model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" },
    ];
  }

  const results: Array<Awaited<ReturnType<typeof executeDirectProviderTest>>> = [];
  for (const target of targets) {
    const provCfg = getProviderConfig(target.provider);
    if (!provCfg) {
      results.push({
        provider: target.provider,
        model: target.model,
        status: 404,
        latency_ms: 0,
        success: false,
        error: "Provider not found",
        classification: "model_not_found",
      });
      continue;
    }

    const credential = await selectActiveCredential(c.env, target.provider);
    const apiKey = credential.apiKey;
    const customBaseUrl = cfg.providerBaseUrls?.[target.provider] || provCfg.baseUrl;

    const targetTimeoutMs =
      target.provider === "antigravity" ||
      target.provider === "gemini" ||
      target.provider === "nvidia" ||
      target.provider === "huggingface" ||
      target.model.includes("3.8") ||
      target.model.includes("r1") ||
      target.model.includes("o1") ||
      target.model.includes("o3")
        ? 35000
        : 20000;

    const res = await executeDirectProviderTest(
      c.env,
      target.provider,
      apiKey,
      target.model,
      targetTimeoutMs,
      customBaseUrl
    );
    results.push(res);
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
    listAntigravityAccounts(c.env),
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
  const body = (await readBody(c)) as {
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
  const body = (await readBody(c)) as { clientId: string; clientSecret: string };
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
  const body = (await readBody(c)) as { token: string };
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

adminRouter.patch("/settings", async (c) => {
  const body = (await readBody(c)) as Partial<GatewaySettings>;
  const cfg = await mutateAdminConfig(c.env, (cfg) => {
    cfg.gatewaySettings = {
      ...(cfg.gatewaySettings || {}),
      ...(body.defaultRoutingStrategy !== undefined ? { defaultRoutingStrategy: body.defaultRoutingStrategy } : {}),
      ...(body.defaultOutputStyle !== undefined ? { defaultOutputStyle: body.defaultOutputStyle } : {}),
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
  const cfg = await getAdminConfig(c.env);
  const principals = [
    { id: "master", name: "Master Token" },
    ...Object.values(cfg.virtualKeys || {}).map((vk) => ({ id: vk.id, name: vk.name })),
  ];
  const summaries = await Promise.all(
    principals.map(async (p) => ({
      id: p.id,
      name: p.name,
      keyPreview: p.id === "master" ? "master" : maskSecret(p.id),
      ...(await getUsageSummary(c.env, p.id)),
    }))
  );
  return c.json({ ok: true, summaries });
});

adminRouter.get("/usage/:keyId", async (c) => {
  const keyId = c.req.param("keyId");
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
  const body = (await readBody(c)) as { enabled?: boolean };
  const cfg = await mutateAdminConfig(c.env, (mut) => {
    const current = mut.gatewaySettings?.enableCircuitBreaker !== false;
    const next = typeof body.enabled === "boolean" ? body.enabled : !current;
    mut.gatewaySettings = {
      ...(mut.gatewaySettings || {}),
      enableCircuitBreaker: next,
    };
  });
  const globalEnabled = cfg.gatewaySettings?.enableCircuitBreaker !== false;
  return c.json({ ok: true, globalEnabled });
});

adminRouter.post("/circuits/:provider/toggle", async (c) => {
  const provider = normalizeProviderId(c.req.param("provider"));
  const body = (await readBody(c)) as { enabled?: boolean };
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
  const all = await listQuotaConnections(c.env);
  // A static "this provider has a quota API" flag is not data: probe each
  // supported connection (the dashboard refreshes quotas one by one anyway) so
  // the main grid only lists connections that really returned buckets. Only
  // statically supported providers are probed; others are never fetched.
  const probed = await Promise.all(
    all.map(async (conn) => {
      if (!conn.quotaSupported) return conn;
      try {
        const result = await fetchConnectionQuota(c.env, conn.provider, {
          index: conn.index,
          id: conn.connectionId,
        });
        return {
          ...conn,
          quotas: result.quotas || [],
          plan: result.plan,
          quotaSupported: result.quotaSupported !== false,
          error: result.error,
          message: result.message,
        };
      } catch (err) {
        return { ...conn, quotas: [], error: err instanceof Error ? err.message : String(err) };
      }
    })
  );
  const { supported: connections, unsupported } = partitionQuotaConnections(probed);
  return c.json({ ok: true, connections, unsupported });
});

adminRouter.post("/quotas/fetch", async (c) => {
  const body = (await readBody(c)) as {
    provider?: string;
    index?: number;
    id?: string;
  };
  const provider = body.provider?.trim();
  if (!provider) {
    return c.json({ error: { message: "provider is required", type: "validation" } }, 400);
  }
  const result = await fetchConnectionQuota(c.env, provider, {
    index: body.index,
    id: body.id,
  });
  return c.json({ ok: true, ...result });
});

export default adminRouter;
