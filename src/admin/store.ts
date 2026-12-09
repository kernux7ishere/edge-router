import type { EnvBindings } from "@/types/provider";
import { ANTIGRAVITY_PUBLIC_CONFIG } from "@/config/constants";
import { normalizeProviderId } from "@/config/providerAliases";
import { getStaticCatalog } from "@/config/modelRegistry";
import { PROVIDER_REGISTRY } from "@/config/providers";
import { getMany, type BulkKvGet } from "@/models/kvBatch";

export interface ProviderCredential {
  id?: string;
  apiKey: string;
  name?: string;
  priority?: number;
  enabled?: boolean;
  createdAt?: string;
  /** Why the credential is disabled (set whenever it is switched off). */
  disabledReason?: string;
  /** ISO timestamp of when it was disabled. */
  disabledAt?: string;
  /**
   * Per-connection proxy pool override.
   *   - undefined → inherit the provider assignment
   *   - "none"    → force a direct connection (ignore provider assignment/relay)
   *   - "<poolId>" → use this proxy pool
   */
  proxyPoolId?: string;
}

export type ProxyStrategy = "none" | "round-robin" | "random";

export interface ProxyEntry {
  id: string;
  url: string;
  label?: string;
  enabled: boolean;
}

export interface ProxyPool {
  id: string;
  name: string;
  entries: ProxyEntry[];
  enabled: boolean;
  /**
   * Relay URL for this pool only (a template with `{url}` or a prefix). A
   * relay close to the pool's region keeps latency down; empty falls back to
   * the provider relay, then the global `gatewaySettings.proxyRelayUrl`.
   */
  relayUrl?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface ProxyAssignment {
  /** Proxy pool id, "none" for explicit direct, or empty for unassigned. */
  poolId: string;
  strategy: ProxyStrategy;
}

// =============================================================================
// EdgeRouter Admin Store (persisted in Cloudflare KV OMNI_KEYS)
// =============================================================================

export interface CustomProvider {
  id: string;
  name: string;
  baseUrl: string;
  apiKeys: string[];
  protocol: "openai" | "anthropic";
  models: string[];
  freeTier: boolean;
  costPerMillionInput: number;
  costPerMillionOutput: number;
  supportsStreaming: boolean;
  supportsTools: boolean;
  supportsVision: boolean;
  /** Explicit icon URL; when empty the icon is discovered from `baseUrl`. */
  iconUrl?: string;
  /** Timestamp of the last stored icon, used for cache busting. */
  iconUpdatedAt?: number;
}

export interface AdminSearchConfig {
  activeProvider:
    | "auto"
    | "searxng"
    | "duckduckgo"
    | "tavily"
    | "serper"
    | "brave"
    | "firecrawl"
    | "exa"
    | "context7"
    | "linkup"
    | "searchapi"
    | "ydc";
  searxngUrl?: string;
  tavilyApiKey?: string;
  serperApiKey?: string;
  braveApiKey?: string;
  firecrawlApiKey?: string;
  exaApiKey?: string;
  context7ApiKey?: string;
  linkupApiKey?: string;
  searchapiApiKey?: string;
  ydcApiKey?: string;
}

export interface VirtualApiKey {
  id: string;
  name: string;
  createdAt: string;
  restricted?: boolean;
  allowedModels: string[];
  rpmLimit?: number;
  dailyBudgetUsd?: number;
  monthlyBudgetUsd?: number;
  totalRequests: number;
  lastUsedAt?: string;
  enabled: boolean;
}

export interface ComboTarget {
  provider: string;
  model: string;
  weight?: number;
  priority?: number;
}

export interface ComboConfig {
  id: string;
  name: string;
  description?: string;
  strategy:
    | "priority"
    | "round-robin"
    | "p2c"
    | "lowest-cost"
    | "random"
    /** Latency-aware: lowest measured TTFT first (priority order until data exists). */
    | "auto-combo";
  targets: ComboTarget[];
  enabled: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface AntigravityOAuthConfig {
  clientId: string;
  clientSecret: string;
  updatedAt?: string;
}

export interface GatewaySettings {
  defaultRoutingStrategy?: string;
  defaultOutputStyle?: string;
  enableModalityBridge?: boolean;
  enableContextCompression?: boolean;
  enableJinaReader?: boolean;
  enableMcpServer?: boolean;
  enableQuotaSharing?: boolean;
  enableCircuitBreaker?: boolean;
  disabledCircuitProviders?: string[];
  /**
   * Global relay URL used to dial HTTP/SOCKS5 proxy pools.
   * Cloudflare Workers cannot dial those proxies directly, so requests go
   * through a relay deployment which performs the upstream dial.
   */
  proxyRelayUrl?: string;
}

/**
 * How multiple API keys for one provider are chosen per request.
 *  - priority:    exhaust the highest-priority tier first (round-robin inside).
 *  - round-robin: rotate across all enabled keys evenly.
 *  - random:      pick a random enabled key.
 *  - least-used:  pick the key used least often by this isolate.
 */
export type KeyStrategy = "priority" | "round-robin" | "random" | "least-used";

export interface ProviderSettings {
  /** Key rotation strategy. Defaults to "priority". */
  keyStrategy?: KeyStrategy;
  /** Sticky-session window (minutes) for least-used/round-robin balancing. */
  stickySessionMinutes?: number;
  /**
   * How this provider reaches its upstream: direct from the Worker, or through
   * the Egress Durable Object. Unset keeps the historical default
   * (`gemini` → "do", every other provider → "direct").
   */
  egressMode?: "direct" | "do";
  /**
   * Durable Object location hint (a Cloudflare hint such as `wnam`/`weur`).
   * Only meaningful with `egressMode: "do"`; defaults to `wnam`.
   */
  egressRegion?: string;
}

/**
 * Structural view of the stored config. The admin mutators need the full type;
 * the request hot path (registered provider clone, candidate resolution) only
 * reads a subset, so narrowing here is safe and keeps those caches honest.
 */
export type AdminConfigView = Pick<
  AdminConfig,
  | "providerStates"
  | "modelStates"
  | "customModels"
  | "removedModels"
  | "customProviders"
  | "combos"
>;

export interface AdminConfig {
  version: number;
  /** Monotonic counter incremented on every save — used for optimistic-concurrency retry. */
  _seq: number;
  providerStates: Record<string, { enabled: boolean }>;
  /** Per-provider runtime settings (e.g. key rotation strategy). */
  providerSettings?: Record<string, ProviderSettings>;
  customProviders: Record<string, CustomProvider>;
  modelStates: Record<string, { enabled: boolean }>;
  customModels: Record<string, string[]>;
  removedModels: Record<string, string[]>;
  searchConfig: AdminSearchConfig;
  virtualKeys: Record<string, VirtualApiKey>;
  combos: Record<string, ComboConfig>;
  antigravityConfig?: AntigravityOAuthConfig;
  providerBaseUrls?: Record<string, string>;
  /** Per-provider egress relay URL (see src/config/upstreamProxy.ts). */
  providerProxyUrls?: Record<string, string>;
  /** Named proxy pools containing HTTP/SOCKS5 upstream proxies. */
  proxyPools?: Record<string, ProxyPool>;
  /** Provider → proxy pool assignment plus rotation strategy. */
  proxyAssignments?: Record<string, ProxyAssignment>;
  gatewaySettings?: GatewaySettings;
  /**
   * AUTH_TOKEN persisted in KV by the admin via the dashboard.
   * When present, overrides wrangler.toml / env.AUTH_TOKEN and survives redeploys.
   */
  authToken?: string;
}


const DEFAULT_ADMIN_CONFIG: AdminConfig = {
  version: 4,
  _seq: 0,
  providerStates: {},
  providerSettings: {},
  customProviders: {},
  modelStates: {},
  customModels: {},
  removedModels: {},
  searchConfig: {
    activeProvider: "auto",
    searxngUrl: "",
    tavilyApiKey: "",
    serperApiKey: "",
    braveApiKey: "",
  },
  virtualKeys: {},
  combos: {},
  providerBaseUrls: {},
  providerProxyUrls: {},
  proxyPools: {},
  proxyAssignments: {},
  gatewaySettings: {},
};

const KV_ADMIN_KEY = "admin:config";
const KV_CUSTOM_KEYS_PREFIX = "keys_";

const CACHE_TTL_MS = 5_000;

/**
 * Reads the stored config from KV's **central** copy instead of a colo cache.
 *
 * KV caches reads at the edge (~60 s): a plain `get` can return the previous
 * document long after a write anywhere, which is what made the combo guard
 * answer 409 on one isolate and 200 on the next, and made a deleted combo
 * "come back". `cacheTtl: 0` asks for the authoritative value; it costs a
 * round trip, so it is used only where correctness beats latency (mutation
 * base, the duplicate guard, the post-write check) — never on the dashboard
 * hot path.
 */
async function getStoredConfigRaw(kv: KVNamespace): Promise<string | null> {
  try {
    return await kv.get(KV_ADMIN_KEY, { cacheTtl: 0 } as never);
  } catch {
    // A runtime that does not support the option: fall back to the plain read.
    return kv.get(KV_ADMIN_KEY);
  }
}
let cache: { data: AdminConfig; ts: number } | null = null;
/**
 * When this isolate last re-read the stored config because a request carried
 * an unknown virtual key (see `reloadAdminConfigKeys`).
 */
let lastKeyReload = 0;

function cloneConfig(cfg: AdminConfig): AdminConfig {
  return structuredClone(cfg);
}

export function invalidateCache(): void {
  cache = null;
}

/**
 * Credential-change subscribers. `keyPool` registers a listener so its short
 * TTL credential cache is dropped whenever keys are written, keeping reads
 * fresh within the same isolate. Decoupled via a hook to avoid a
 * store <-> keyPool circular import.
 */
const credentialChangeListeners = new Set<(providerId: string) => void>();

export function onCredentialsChanged(listener: (providerId: string) => void): void {
  credentialChangeListeners.add(listener);
}

export function notifyCredentialsChanged(providerId: string): void {
  // Drop this isolate's raw stored-credential cache so reads are fresh.
  for (const cache of knownStoredCredCaches) {
  cache.delete(normalizeProviderId(providerId));
  }
  for (const listener of credentialChangeListeners) {
  try {
  listener(providerId);
  } catch {
  // never let a listener break a write
  }
  }
}

/**
 * Shallow clone of the top-level container plus the mutable sub-objects that
 * admin mutators touch. This is dramatically cheaper than the previous
 * `JSON.parse(JSON.stringify(cfg))` deep clone, which serialized the entire
 * config (virtual keys, model states, custom models, ...) on *every*
 * getAdminConfig call — including hot cache hits (>=4x per chat request).
 */
function cloneConfigShallow(cfg: AdminConfig): AdminConfig {
  // Shallow-copy the container, but deep-copy the nested maps whose entries are
  // mutated in place by admin mutators (e.g. `cfg.virtualKeys[id].enabled = ...`,
  // `cfg.customProviders[id].models = [...]`, `cfg.proxyPools[id].entries`).
  // Cheap: these maps hold only a handful of entries, unlike the old
  // JSON.parse(JSON.stringify(cfg)) which serialized the entire config.
  const deep = <T>(value: T): T => (value == null ? value : structuredClone(value));
  // Legacy default-combo flags from old KV blobs are tolerated on read but are
  // not part of the type any more: drop them from the returned copy.
  const { _deletedDefaultCombos: _d, _keylessCombosMigrated: _k, ...rest } = cfg as AdminConfig & {
    _deletedDefaultCombos?: unknown;
    _keylessCombosMigrated?: unknown;
  };
  void _d;
  void _k;
  return {
    ...rest,
    providerStates: { ...(cfg.providerStates ?? {}) },
    providerSettings: { ...(cfg.providerSettings ?? {}) },
    customProviders: deep(cfg.customProviders ?? {}),
    modelStates: { ...(cfg.modelStates ?? {}) },
    customModels: { ...(cfg.customModels ?? {}) },
    removedModels: { ...(cfg.removedModels ?? {}) },
    virtualKeys: deep(cfg.virtualKeys ?? {}),
    combos: deep(cfg.combos ?? {}),
    searchConfig: { ...(cfg.searchConfig ?? {}) },
    providerBaseUrls: { ...(cfg.providerBaseUrls ?? {}) },
    providerProxyUrls: { ...(cfg.providerProxyUrls ?? {}) },
    proxyPools: deep(cfg.proxyPools ?? {}),
    proxyAssignments: deep(cfg.proxyAssignments ?? {}),
    gatewaySettings: { ...(cfg.gatewaySettings ?? {}) },
  };
}

/**
 * Combos are now entirely user-authored: only what the admin saved under
 * `combos` is served. There are no built-in defaults any more.
 *
 * Old KV configs may still carry `_deletedDefaultCombos` /
 * `_keylessCombosMigrated` from previous builds; they are tolerated (ignored)
 * on read and dropped from the type — they never crash a load.
 */
function mergeCombos(p: Partial<AdminConfig>): Record<string, ComboConfig> {
  return { ...(p.combos ?? {}) };
}

/**
 * Idempotent AdminConfig migration to v3.
 * ARCHITECTURAL CONTRACT:
 * Called inside getAdminConfig(), which is called inside mutateAdminConfig().
 * NEVER call mutateAdminConfig(), getAdminConfig(), or any helper that calls them here.
 * Persist directly via kv.put() to avoid infinite recursion.
 */
const SEARCH_KEY_CONFIG_FIELDS: Array<{ id: string; field: keyof AdminSearchConfig }> = [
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

/**
 * Moves legacy `searchConfig.*ApiKey` values into the provider credential
 * store (KV `credentials_<id>`) so search providers behave like every other
 * provider. Also moves the SearXNG URL to `providerBaseUrls.searxng`.
 *
 * Called from `migrateAdminConfigToV2`; persists directly through KV to avoid
 * re-entering the config mutators.
 */
async function migrateLegacySearchProviderKeys(
  env: EnvBindings | undefined,
  cfg: AdminConfig
): Promise<boolean> {
  const kv = env?.OMNI_KEYS;
  let changed = false;
  const now = new Date().toISOString();

  for (const { id, field } of SEARCH_KEY_CONFIG_FIELDS) {
    const raw = String((cfg.searchConfig as any)?.[field] || "").trim();
    if (!raw) continue;

    const incoming = raw
      .split(",")
      .map((key) => key.trim())
      .filter(Boolean);
    if (incoming.length === 0) continue;

    const existing: ProviderCredential[] = [];
    if (kv) {
      try {
        const stored = await kv.get("credentials_" + id);
        if (stored) {
          const parsed = JSON.parse(stored);
          if (Array.isArray(parsed)) existing.push(...parsed);
        }
        if (existing.length === 0) {
          const legacy = await kv.get(KV_CUSTOM_KEYS_PREFIX + id);
          for (const key of (legacy || "").split(",")) {
            const trimmed = key.trim();
            if (trimmed) existing.push({ apiKey: trimmed, enabled: true });
          }
        }
      } catch {}
    } else {
      existing.push(...(inMemoryCredentials[id] || []));
    }

    const merged = new Map<string, ProviderCredential>();
    for (const item of existing) {
      const apiKey = String(item?.apiKey || "").trim();
      if (apiKey) merged.set(apiKey, item);
    }
    let priority =
      existing.reduce((max, item, idx) => Math.max(max, item.priority ?? idx + 1), 0) + 1;
    for (const apiKey of incoming) {
      if (merged.has(apiKey)) continue;
      merged.set(apiKey, {
        apiKey,
        priority: priority++,
        enabled: true,
        createdAt: now,
      });
    }

    const list = Array.from(merged.values());
    if (kv) {
      await Promise.all([
        kv.put("credentials_" + id, JSON.stringify(list)),
        kv.put(KV_CUSTOM_KEYS_PREFIX + id, list.map((item) => item.apiKey).join(",")),
      ]);
    } else {
      inMemoryCredentials[id] = list;
    }
    (cfg.searchConfig as any)[field] = "";
    changed = true;
  }

  const searxUrl = String(cfg.searchConfig?.searxngUrl || "").trim();
  if (searxUrl) {
    if (!cfg.providerBaseUrls) cfg.providerBaseUrls = {};
    if (!cfg.providerBaseUrls.searxng) cfg.providerBaseUrls.searxng = searxUrl;
    cfg.searchConfig.searxngUrl = "";
    changed = true;
  }

  return changed;
}

async function migrateAdminConfigToV2Body(
  env: EnvBindings | undefined,
  cfg: AdminConfig
): Promise<boolean> {
  if (cfg.version && cfg.version >= 3) {
    return false;
  }

  cfg.customProviders = cfg.customProviders || {};
  cfg.customModels = cfg.customModels || {};
  cfg.removedModels = cfg.removedModels || {};
  cfg.providerStates = cfg.providerStates || {};
  cfg.combos = cfg.combos || {};
  cfg.virtualKeys = cfg.virtualKeys || {};
  cfg.providerBaseUrls = cfg.providerBaseUrls || {};
  cfg.providerProxyUrls = cfg.providerProxyUrls || {};
  cfg.proxyPools = cfg.proxyPools || {};
  cfg.proxyAssignments = cfg.proxyAssignments || {};
  cfg.modelStates = cfg.modelStates || {};

  const kv = env?.OMNI_KEYS;

  // 1. Consolidate duplicate custom providers into canonical IDs
  const customProviderEntries = Object.entries(cfg.customProviders);
  for (const [dupId, dupProv] of customProviderEntries) {
    const canonicalId = normalizeProviderId(dupId);
    if (canonicalId !== dupId) {
      let realKeys: string[] = [];

      if (kv) {
        const rawCreds = await kv.get("credentials_" + dupId);
        if (rawCreds) {
          try {
            const parsed = JSON.parse(rawCreds);
            if (Array.isArray(parsed)) {
              for (const item of parsed) {
                if (item?.apiKey && typeof item.apiKey === "string" && !item.apiKey.includes("***")) {
                  realKeys.push(item.apiKey.trim());
                }
              }
            }
          } catch {}
        }
        const legacyKeys = await kv.get(KV_CUSTOM_KEYS_PREFIX + dupId);
        if (legacyKeys) {
          for (const k of legacyKeys.split(",")) {
            const trimmed = k.trim();
            if (trimmed && !trimmed.includes("***")) {
              realKeys.push(trimmed);
            }
          }
        }
      }

      for (const k of dupProv.apiKeys || []) {
        const trimmed = (k || "").trim();
        if (trimmed && !trimmed.includes("***")) {
          realKeys.push(trimmed);
        }
      }

      realKeys = Array.from(new Set(realKeys));

      if (realKeys.length > 0) {
        if (kv) {
          const existingRaw = await kv.get("credentials_" + canonicalId);
          let existingCreds: ProviderCredential[] = [];
          if (existingRaw) {
            try {
              const parsed = JSON.parse(existingRaw);
              if (Array.isArray(parsed)) existingCreds = parsed;
            } catch {}
          }
          const mergedCreds = Array.from(
            new Map(
              [...existingCreds, ...realKeys.map((k) => ({ apiKey: k }))]
                .filter((item) => item && item.apiKey && !item.apiKey.includes("***"))
                .map((item) => [item.apiKey, item])
            ).values()
          );
          await Promise.all([
            kv.put("credentials_" + canonicalId, JSON.stringify(mergedCreds)),
            kv.put(KV_CUSTOM_KEYS_PREFIX + canonicalId, mergedCreds.map((c) => c.apiKey).join(",")),
          ]);
        } else {
          inMemoryCredentials[canonicalId] = Array.from(
            new Map(
              [...(inMemoryCredentials[canonicalId] || []), ...realKeys.map((k) => ({ apiKey: k }))]
                .filter((item) => item && item.apiKey && !item.apiKey.includes("***"))
                .map((item) => [item.apiKey, item])
            ).values()
          );
        }
        if (cfg.customProviders[canonicalId]) {
          const cur = cfg.customProviders[canonicalId].apiKeys || [];
          cfg.customProviders[canonicalId].apiKeys = Array.from(new Set([...cur, ...realKeys]));
        }
      }

      const dupModels = dupProv.models || [];
      const dupCustomModels = cfg.customModels[dupId] || [];
      const combinedModels = Array.from(new Set([...dupModels, ...dupCustomModels]));
      if (combinedModels.length > 0) {
        cfg.customModels[canonicalId] = Array.from(
          new Set([...(cfg.customModels[canonicalId] || []), ...combinedModels])
        );
      }

      if (cfg.providerStates[dupId]) {
        if (!cfg.providerStates[canonicalId]) {
          cfg.providerStates[canonicalId] = cfg.providerStates[dupId];
        }
        delete cfg.providerStates[dupId];
      }

      if (kv) {
        try {
          await Promise.all([
            kv.delete("credentials_" + dupId),
            kv.delete(KV_CUSTOM_KEYS_PREFIX + dupId),
          ]);
        } catch {}
      }

      delete cfg.customProviders[dupId];
      delete cfg.customModels[dupId];
      delete cfg.removedModels[dupId];
    }
  }

  // 2. Clean redundant static models from customModels
  for (const [pId, models] of Object.entries(cfg.customModels || {})) {
    const canonicalId = normalizeProviderId(pId);
    if (canonicalId !== pId) {
      cfg.customModels[canonicalId] = Array.from(
        new Set([...(cfg.customModels[canonicalId] || []), ...models])
      );
      delete cfg.customModels[pId];
    }

    const targetId = canonicalId;
    const currentModels = cfg.customModels[targetId] || [];
    const staticModels = new Set([
      ...(getStaticCatalog(targetId) || []),
      ...(PROVIDER_REGISTRY[targetId]?.models || []),
    ]);

    const cleaned = currentModels.filter((m) => !staticModels.has(m));
    const uniqueCleaned = Array.from(new Set(cleaned));

    if (uniqueCleaned.length === 0) {
      delete cfg.customModels[targetId];
    } else if (uniqueCleaned.length !== currentModels.length) {
      cfg.customModels[targetId] = uniqueCleaned;
    }
  }

  // 3. Normalize combo targets to canonical provider IDs
  for (const combo of Object.values(cfg.combos || {})) {
    if (combo.targets && Array.isArray(combo.targets)) {
      for (const target of combo.targets) {
        const norm = normalizeProviderId(target.provider);
        if (norm !== target.provider) {
          target.provider = norm;
        }
      }
    }
  }

  // 4. Normalize modelStates and removedModels keys
  for (const key of Object.keys(cfg.modelStates || {})) {
    const slashIdx = key.indexOf("/");
    if (slashIdx === -1) continue;
    const prefix = key.slice(0, slashIdx);
    const normalized = normalizeProviderId(prefix);
    if (normalized !== prefix) {
      const canonicalKey = normalized + key.slice(slashIdx);
      if (!cfg.modelStates[canonicalKey]) {
        cfg.modelStates[canonicalKey] = cfg.modelStates[key];
      }
      delete cfg.modelStates[key];
    }
  }

  for (const dupId of Object.keys(cfg.removedModels || {})) {
    const normalized = normalizeProviderId(dupId);
    if (normalized !== dupId) {
      const existingRemoved = cfg.removedModels[normalized] || [];
      cfg.removedModels[normalized] = Array.from(
        new Set([...existingRemoved, ...(cfg.removedModels[dupId] || [])])
      );
      delete cfg.removedModels[dupId];
    }
  }

  cfg.version = 3;
  return true;
}

/**
 * Idempotent AdminConfig migration entry point.
 *
 * v2/v3 → v4 additionally moves legacy search API keys into the provider
 * credential store, turning search engines into first-class providers.
 */
export async function migrateAdminConfigToV2(
  env: EnvBindings | undefined,
  cfg: AdminConfig
): Promise<boolean> {
  if (cfg.version && cfg.version >= 4) return false;

  if (!cfg.version || cfg.version < 3) {
    await migrateAdminConfigToV2Body(env, cfg);
  }
  await migrateLegacySearchProviderKeys(env, cfg);

  cfg.version = 4;
  return true;
}

/**
 * Loads (and memoizes) the canonical config object. The returned object is
 * shared and must be treated as read-only: request hot paths use it directly to
 * avoid cloning on every call, while `getAdminConfig` keeps returning an
 * isolated clone for admin mutators.
 */
/**
 * A virtual key that is not in the cached config may have been created after
 * this isolate cached it (another POP, up to `CACHE_TTL_MS` of staleness).
 * Re-read the stored config once and keep it if it is newer. Returns the
 * fresher config, or null when nothing new was stored.
 *
 * Rate limited per isolate so an invalid key cannot stampede KV.
 */
/**
 * Revoked virtual keys, stored on their own so revocation is **not** subject
 * to the propagation of the whole config document.
 *
 * `admin:config` is a single large value; a key deleted from it can keep
 * answering (and keep appearing in the dashboard list) until every colo sees
 * the new copy. A small key written per revocation spreads far faster, and it
 * is checked on every key resolution, so a revoked key fails closed while the
 * config is still stale. The entries expire on their own.
 */
const KV_REVOKED_KEYS = "admin:revoked-keys";
const REVOKED_KEY_TTL_SECONDS = 7 * 24 * 60 * 60;

/** How long a revocation read may be trusted before it is re-read (per isolate). */
const REVOKED_KEYS_TTL_MS = 10_000;
const revokedKeysCache = new WeakMap<object, { at: number; ids: Set<string> }>();

/** Records `id` as revoked (called by the delete route). */
export async function markVirtualKeyRevoked(env: EnvBindings, id: string): Promise<void> {
  const kv = env.OMNI_KEYS;
  if (!kv) return;
  const blobKey = kv as unknown as object;
  const current = await readRevokedKeys(env, { force: true });
  current.add(id);
  await kv.put(KV_REVOKED_KEYS, JSON.stringify(Array.from(current)), {
    expirationTtl: REVOKED_KEY_TTL_SECONDS,
  });
  // Drop the fast-resolution record too: the key must not resolve again.
  await kv.delete(KV_NEW_KEY_PREFIX + id).catch(() => {});
  revokedKeysCache.set(blobKey, { at: Date.now(), ids: current });
  // The dashboard list must not show it either.
  invalidateCache();
}

/** True when `id` was revoked recently (fails closed when unreadable: false). */
export async function isVirtualKeyRevoked(env: EnvBindings, id: string): Promise<boolean> {
  if (!env.OMNI_KEYS) return false;
  return (await readRevokedKeys(env)).has(id);
}

async function readRevokedKeys(
  env: EnvBindings,
  options: { force?: boolean } = {},
): Promise<Set<string>> {
  const kv = env.OMNI_KEYS;
  if (!kv) return new Set();
  const blobKey = kv as unknown as object;
  const cached = revokedKeysCache.get(blobKey);
  if (!options.force && cached && Date.now() - cached.at < REVOKED_KEYS_TTL_MS) return cached.ids;
  try {
    const raw = await kv.get(KV_REVOKED_KEYS);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    const ids = new Set(Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : []);
    revokedKeysCache.set(blobKey, { at: Date.now(), ids });
    return ids;
  } catch {
    return cached?.ids ?? new Set();
  }
}

/**
 * Brand-new virtual keys, stored one small value per key.
 *
 * `admin:config` is a single large document: a key created a moment ago can be
 * absent from a colo's copy for a while, which made fresh keys answer 401 for
 * 12-60 s. This per-key record propagates far faster and lets `resolvePrincipal`
 * find a key that its cached config does not have yet. It is removed when the key
 * is revoked and expires on its own.
 */
const KV_NEW_KEY_PREFIX = "admin:key:";
const NEW_KEY_TTL_SECONDS = 24 * 60 * 60;

/** Records the created key's fields for fast resolution (called by create). */
export async function markVirtualKeyCreated(
  env: EnvBindings,
  key: NonNullable<AdminConfig["virtualKeys"]>[string],
): Promise<void> {
  const kv = env.OMNI_KEYS;
  if (!kv || !key?.id) return;
  // Only what key resolution needs; usage and counters live elsewhere.
  const record = {
    id: key.id,
    name: key.name,
    restricted: key.restricted,
    allowedModels: key.allowedModels,
    rpmLimit: key.rpmLimit,
    enabled: key.enabled !== false,
  };
  await kv.put(KV_NEW_KEY_PREFIX + key.id, JSON.stringify(record), { expirationTtl: NEW_KEY_TTL_SECONDS });
}

/** The fast record of a key this isolate's config does not know (or null). */
export async function lookupNewVirtualKey(
  env: EnvBindings,
  id: string,
): Promise<NonNullable<AdminConfig["virtualKeys"]>[string] | null> {
  const kv = env.OMNI_KEYS;
  if (!kv || !id) return null;
  try {
    const raw = await kv.get(KV_NEW_KEY_PREFIX + id);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed.id !== id || parsed.enabled === false) return null;
    return {
      id,
      name: typeof parsed.name === "string" ? parsed.name : id,
      restricted: parsed.restricted === true,
      allowedModels: Array.isArray(parsed.allowedModels) ? parsed.allowedModels.filter((m): m is string => typeof m === "string") : [],
      rpmLimit: typeof parsed.rpmLimit === "number" ? parsed.rpmLimit : undefined,
      enabled: true,
      createdAt: "",
      totalRequests: 0,
    };
  } catch {
    return null;
  }
}

export async function reloadAdminConfigKeys(
  env: EnvBindings,
  options: { force?: boolean } = {},
): Promise<AdminConfig | null> {
  const kv = env.OMNI_KEYS;
  if (!kv) return null;
  const now = Date.now();
  // A re-read while another writer may have just added or removed a key is
  // throttled per isolate; the caller can ask once more with `force` after a
  // short wait (a key created moments ago must work on first use).
  if (!options.force && now - lastKeyReload < KEY_RELOAD_MIN_MS) return null;
  lastKeyReload = now;
  try {
    const raw = await kv.get(KV_ADMIN_KEY);
    if (!raw) return null;
    const seq = (JSON.parse(raw) as Partial<AdminConfig>)._seq ?? 0;
    const current = Math.max(cache?.data._seq ?? 0, ownWriteSeq.get(kv as unknown as object) ?? 0);
    if (seq <= current) return null;
    // Adopt the stored copy in place so shared references stay valid.
    return loadAdminConfig(env, { force: true });
  } catch {
    return null;
  }
}

/** Minimum gap between the reloads above (one per second per isolate). */
const KEY_RELOAD_MIN_MS = 1_000;

async function loadAdminConfig(
  env: EnvBindings,
  options: { force?: boolean } = {},
): Promise<AdminConfig> {
  const now = Date.now();
  if (!options.force && cache && now - cache.ts < CACHE_TTL_MS) return cache.data;

  const kv = env.OMNI_KEYS;
  if (!kv) {
    const def = cloneConfig(DEFAULT_ADMIN_CONFIG);
    cache = { data: def, ts: now };
    return def;
  }

  try {
    const raw = await kv.get(KV_ADMIN_KEY);
    if (raw) {
      const p = JSON.parse(raw) as Partial<AdminConfig>;
      const merged: AdminConfig = {
        ...DEFAULT_ADMIN_CONFIG,
        ...p,
        _seq: p._seq ?? 0,
        searchConfig: { ...DEFAULT_ADMIN_CONFIG.searchConfig, ...(p.searchConfig ?? {}) },
        virtualKeys: { ...(p.virtualKeys ?? {}) },
        providerStates: { ...(p.providerStates ?? {}) },
        providerSettings: { ...(p.providerSettings ?? {}) },
        customProviders: { ...(p.customProviders ?? {}) },
        modelStates: { ...(p.modelStates ?? {}) },
        customModels: { ...(p.customModels ?? {}) },
        removedModels: { ...(p.removedModels ?? {}) },
        combos: mergeCombos(p),
        antigravityConfig: p.antigravityConfig,
        providerBaseUrls: { ...(p.providerBaseUrls ?? {}) },
        providerProxyUrls: { ...(p.providerProxyUrls ?? {}) },
        proxyPools: { ...(p.proxyPools ?? {}) },
        proxyAssignments: { ...(p.proxyAssignments ?? {}) },
        gatewaySettings: { ...(p.gatewaySettings ?? {}) },
      };

      let needsPersist = false;
      if (!p.version || p.version < 4) {
        try {
          const migrated = await migrateAdminConfigToV2(env, merged);
          if (migrated) needsPersist = true;
        } catch (mErr) {
          console.error("[EdgeRouter Store] Error during migrateAdminConfigToV2:", mErr);
        }
      }

      // Legacy `_deletedDefaultCombos` / `_keylessCombosMigrated` flags from
      // older builds are ignored: default combos no longer exist. They are
      // simply left in the raw KV blob until the next write replaces it.

      // Never `put` on the read path: `GET /api/admin/config` (the dashboard
      // boot) must not rewrite the config, or a concurrent admin edit can be
      // dropped by the `_seq` compare-and-set in `mutateAdminConfig`. The
      // migration flags are persisted by the next real write instead.
      if (needsPersist) syncPendingMigration(env, merged);

      // Never adopt an older copy than the cache already holds (KV across POPs
      // can answer with the previous version for a moment).
      if (cache && (cache.data._seq ?? 0) > (merged._seq ?? 0)) return cache.data;
      cache = { data: merged, ts: now };
      return merged;
    }
  } catch {
    // corrupted JSON — fall through to default
  }

  const def = cloneConfig(DEFAULT_ADMIN_CONFIG);
  cache = { data: def, ts: now };
  return def;
}

/**
 * Migration flags produced by a read (version bump) are written with the *next*
 * config mutation, outside of any read.
 */
const pendingMigrationByEnv = new WeakMap<object, AdminConfig>();

function syncPendingMigration(env: EnvBindings, cfg: AdminConfig) {
  pendingMigrationByEnv.set(env as unknown as object, cfg);
}

/** Applies the read-time migration flags to a config about to be saved. */
export function takePendingMigration(env: EnvBindings, cfg: AdminConfig): AdminConfig {
  const pending = pendingMigrationByEnv.get(env as unknown as object);
  if (!pending) return cfg;
  pendingMigrationByEnv.delete(env as unknown as object);
  return {
    ...cfg,
    version: cfg.version ?? pending.version,
  };
}

/** Returns an isolated copy. Use this in admin mutators. */
export async function getAdminConfig(env: EnvBindings): Promise<AdminConfig> {
  return cloneConfigShallow(await loadAdminConfig(env));
}

/**
 * Returns the shared, read-only config for request hot paths. Never mutate the
 * result: the same object is handed to every request until the cache expires.
 * Stable object identity is also what lets the model/candidate caches work.
 */
export async function getAdminConfigShared(env: EnvBindings): Promise<AdminConfig> {
  return loadAdminConfig(env);
}

/** Per-provider egress setting in the shape the egress layer expects. */
export function egressSettingFor(
  cfg: Pick<AdminConfig, "providerSettings"> | undefined,
  providerId: string,
): { mode?: "direct" | "do"; region?: string } | undefined {
  const ps = cfg?.providerSettings?.[providerId];
  if (!ps || (ps.egressMode === undefined && ps.egressRegion === undefined)) return undefined;
  return { mode: ps.egressMode, region: ps.egressRegion };
}

/**
 * An isolated copy read from the stored document, bypassing the 5 s isolate
 * cache. Use it right after a write (and for `?fresh=1`), so the answer cannot
 * be a pre-write copy.
 */
export async function getAdminConfigFresh(env: EnvBindings): Promise<AdminConfig> {
  return cloneConfigShallow(await loadAdminConfig(env, { force: true }));
}

/**
 * Per-combo existence marker, written on create and deleted on delete.
 *
 * The whole `admin:config` document is large and reaches other colos late; a
 * small standalone key propagates much faster, so the duplicate guard can
 * `get` it (a reliable read of a known key) instead of depending on the whole
 * document arriving in time. This is what makes create → duplicate-create →
 * 409 deterministic across runs and colos.
 */
function comboMarkerKey(id: string): string {
  return `admin:combo:${id}`;
}

export async function markComboCreated(env: EnvBindings, id: string): Promise<void> {
  const kv = env.OMNI_KEYS;
  if (!kv) return;
  try {
    await kv.put(comboMarkerKey(id), "1", { expirationTtl: 30 * 86400 });
  } catch (err) {
    // Never fail a create because the marker could not be written; the guard
    // falls back to the document.
    console.warn("[admin] combo marker write failed:", err instanceof Error ? err.message : err);
  }
}

export async function clearComboMarker(env: EnvBindings, id: string): Promise<void> {
  const kv = env.OMNI_KEYS;
  if (!kv) return;
  try {
    await kv.delete(comboMarkerKey(id));
  } catch (err) {
    console.warn("[admin] combo marker delete failed:", err instanceof Error ? err.message : err);
  }
}

/** True when the marker (or a fresh document read) says the combo exists. */
export async function comboMarkerExists(env: EnvBindings, id: string): Promise<boolean> {
  const kv = env.OMNI_KEYS;
  if (!kv) return false;
  try {
    return (await kv.get(comboMarkerKey(id))) !== null;
  } catch {
    return false;
  }
}

/**
 * Waits (briefly) until a forced-fresh read makes `check` true.
 *
 * A write is complete for the writer the moment it returns, but another colo's
 * read can still serve the previous `admin:config` copy for a moment. Callers
 * that answer "meaningful state" (a create, a delete) use this so the answer —
 * and the dashboard's immediate reload — cannot contradict the write.
 * Returns false on timeout instead of throwing: a slow propagation must not
 * turn a successful write into a failure.
 */
export async function waitForConfig(
  env: EnvBindings,
  check: (cfg: AdminConfig) => boolean,
  timeoutMs = 2_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (let probe = 0; ; probe++) {
    invalidateCache();
    const cfg = await getAdminConfigFresh(env);
    if (check(cfg)) return true;
    if (Date.now() >= deadline) return false;
    await settle(Math.min(50 * (probe + 1), 250));
  }
}

/**
 * The stored config document exactly as KV currently holds it, bypassing both
 * the isolate cache and any "newer-than-cache" rule.
 *
 * Used where a guard must reject a duplicate even when another colo wrote it a
 * heartbeat ago: the cache can be older than KV, but this read never is (within
 * KV's own consistency). `null` means "nothing stored" or unreadable.
 */
export async function peekStoredAdminConfig(env: EnvBindings): Promise<AdminConfig | null> {
  const kv = env.OMNI_KEYS;
  if (!kv) return null;
  try {
    const raw = await getStoredConfigRaw(kv);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<AdminConfig>;
    return { ...DEFAULT_ADMIN_CONFIG, ...parsed, _seq: parsed._seq ?? 0 } as AdminConfig;
  } catch {
    return null;
  }
}

export async function saveAdminConfig(env: EnvBindings, cfg: AdminConfig): Promise<void> {
  const kv = env.OMNI_KEYS;
  cfg = takePendingMigration(env, cfg);
  if (kv) await kv.put(KV_ADMIN_KEY, JSON.stringify(cfg));
  cache = { data: cloneConfig(cfg), ts: Date.now() };
}

/**
 * Last config version written by this isolate. Kept apart from the read cache
 * (which expires after `CACHE_TTL_MS`): a stale re-read must never adopt a
 * base older than our own last write.
 */
const ownWriteSeq = new WeakMap<object, number>();

/** Per-environment mutex: serialises writers that share this isolate. */
const adminConfigLocks = new WeakMap<object, Promise<void>>();
async function adminConfigLock(env: EnvBindings): Promise<() => void> {
  const key = env as unknown as object;
  const previous = adminConfigLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => (release = resolve));
  adminConfigLocks.set(key, previous.then(() => current));
  await previous;
  return () => {
    release();
    if (adminConfigLocks.get(key) === current) adminConfigLocks.delete(key);
  };
}

/** Small delay used before re-reading the stored config (KV propagation). */
const settle = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The stored config and its version — the base a mutation is applied to. */
async function readBase(env: EnvBindings): Promise<{ cfg: AdminConfig; seq: number }> {
  const kv = env.OMNI_KEYS;
  if (!kv) {
    const base = await loadAdminConfig(env, { force: true });
    return { cfg: base, seq: base._seq ?? 0 };
  }
  // A mutation must build on the authoritative document, never a colo-cached
  // older copy (that is how two writers both "succeeded").
  try {
    const raw = await getStoredConfigRaw(kv);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<AdminConfig>;
      const merged = { ...DEFAULT_ADMIN_CONFIG, ...parsed, _seq: parsed._seq ?? 0 } as AdminConfig;
      return { cfg: cloneConfigShallow(merged), seq: merged._seq };
    }
  } catch {
    // Fall through to the normal (possibly cached) read.
  }
  const base = await loadAdminConfig(env, { force: true });
  return { cfg: base, seq: base._seq ?? 0 };
}

export async function mutateAdminConfig(
  env: EnvBindings,
  mutator: (cfg: AdminConfig) => void,
  maxRetries = 4,
  options: { retryOnError?: (err: unknown) => boolean } = {},
): Promise<AdminConfig> {
  // KV has no compare-and-set, so a mutation is:
  //   1. read the stored config and its version `_seq`;
  //   2. apply the mutation on that copy (inside the in-isolate mutex);
  //   3. write it, then read it back;
  //   4. if the stored version is not ours, our write lost a race (KV is
  //      eventually consistent, so the read-back may also return an older
  //      copy) — wait for propagation and replay on top of the winner.
  // The commit still returns the copy it wrote, so the caller (and every
  // endpoint that reads next) sees its own write.
  const release = await adminConfigLock(env);
  try {
    const kv = env.OMNI_KEYS;
    const own = kv ? ownWriteSeq.get(kv as unknown as object) ?? 0 : 0;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      invalidateCache();
      const { cfg, seq } = await readBase(env);
      if (seq < own) {
        // A stale read found an older copy than our last write: never mutate
        // on top of it, wait for the write to propagate and try again.
        await settle(25 * (attempt + 1));
        continue;
      }
      const version = seq + 1;
      cfg._seq = version;
      try {
        mutator(cfg);
      } catch (err) {
        // A mutator that cannot apply its change on this base (e.g. "the combo
        // already exists") must abort the whole mutation, not just one
        // attempt: retrying or falling through to the last-resort write would
        // apply it anyway. `retryOnError` opts a caller into a retry instead.
        if (!options.retryOnError?.(err)) throw err;
        await settle(25 * (attempt + 1));
        continue;
      }
      await saveAdminConfig(env, cfg);
      if (!kv) return cloneConfigShallow(cfg);
      ownWriteSeq.set(kv as unknown as object, version);

      // Read-back: confirm the stored copy is the one we just wrote.
      let confirmed = false;
      if (attempt < maxRetries) {
        for (let probe = 0; probe < 3 && !confirmed; probe++) {
          if (probe > 0) await settle(50 * probe);
          const stored = await getStoredConfigRaw(kv);
          if (!stored) continue;
          try {
            if (((JSON.parse(stored) as Partial<AdminConfig>)._seq ?? 0) >= version) confirmed = true;
          } catch {}
        }
        if (!confirmed) {
          // Our write has not surfaced yet. If another writer got there first,
          // the next loop replays on its base; otherwise this is propagation
          // delay and replaying on our own base is harmless (same result).
          continue;
        }
      }
      return cloneConfigShallow(cfg);
    }
    // Still contended after the retries: replay once on the freshest copy.
    invalidateCache();
    const { cfg, seq } = await readBase(env);
    const version = Math.max(seq, own) + 1;
    cfg._seq = version;
    mutator(cfg);
    await saveAdminConfig(env, cfg);
    if (env.OMNI_KEYS) ownWriteSeq.set(env.OMNI_KEYS as unknown as object, version);
    return cloneConfigShallow(cfg);
  } finally {
    release();
  }
}

export async function deleteCombo(env: EnvBindings, comboId: string): Promise<void> {
  await mutateAdminConfig(env, (cfg) => {
    delete cfg.combos[comboId];
  });
  // The write is the truth; make sure the isolate cannot keep serving a cached
  // copy of the just-deleted combo (list and the create guard read this cache).
  invalidateCache();
}

export async function getAntigravityOAuthCredentials(
  env: EnvBindings
): Promise<{ clientId: string; clientSecret: string; isConfigured: boolean }> {
  const cfg = await getAdminConfig(env);
  const fromKv = cfg.antigravityConfig;

  const clientId =
    fromKv?.clientId?.trim() ||
    (typeof env.ANTIGRAVITY_CLIENT_ID === "string" ? env.ANTIGRAVITY_CLIENT_ID.trim() : "") ||
    ANTIGRAVITY_PUBLIC_CONFIG.clientId;

  const clientSecret =
    fromKv?.clientSecret?.trim() ||
    (typeof env.ANTIGRAVITY_CLIENT_SECRET === "string" ? env.ANTIGRAVITY_CLIENT_SECRET.trim() : "") ||
    ANTIGRAVITY_PUBLIC_CONFIG.clientSecret;

  const isConfigured = Boolean(clientId && clientSecret);
  return { clientId, clientSecret, isConfigured };
}

export function slugifyProviderId(name: string): string {
  return (
    name
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "provider"
  );
}

const inMemoryCredentials: Record<string, ProviderCredential[]> = {};

function normalizeCredentialEntry(item: Partial<ProviderCredential>, fallbackIndex?: number): ProviderCredential | null {
  const apiKey = typeof item?.apiKey === "string" ? item.apiKey.trim() : "";
  if (!apiKey) return null;
  const priority =
    typeof item.priority === "number" && Number.isFinite(item.priority)
      ? Math.max(1, Math.floor(item.priority))
      : fallbackIndex !== undefined
        ? fallbackIndex + 1
        : undefined;
  return {
    ...(item.id ? { id: String(item.id).trim() } : {}),
    apiKey,
    ...(typeof item.name === "string" && item.name.trim() ? { name: item.name.trim() } : {}),
    ...(priority !== undefined ? { priority } : {}),
    enabled: item.enabled !== false,
    ...(typeof item.createdAt === "string" && item.createdAt ? { createdAt: item.createdAt } : {}),
    ...(typeof item.proxyPoolId === "string" && item.proxyPoolId.trim()
      ? { proxyPoolId: item.proxyPoolId.trim() }
      : {}),
  };
}

// Short TTL cache for raw stored credentials. `/config` reads credentials for
// every provider; without this each provider costs up to two KV round-trips.
// Scoped per env (WeakMap) and invalidated whenever credentials are written.
const STORED_CRED_TTL_MS = 2_000;
const storedCredCaches = new WeakMap<object, Map<string, { data: ProviderCredential[]; ts: number }>>();
const knownStoredCredCaches = new Set<Map<string, { data: ProviderCredential[]; ts: number }>>();

function storedCredCache(env: EnvBindings): Map<string, { data: ProviderCredential[]; ts: number }> {
  let m = storedCredCaches.get(env as unknown as object);
  if (!m) {
  m = new Map();
  storedCredCaches.set(env as unknown as object, m);
  knownStoredCredCaches.add(m);
  }
  return m;
}

export async function getStoredProviderCredentials(env: EnvBindings, providerId: string): Promise<ProviderCredential[]> {
  providerId = normalizeProviderId(providerId);
  const kv = env.OMNI_KEYS;
  if (!kv) return (inMemoryCredentials[providerId] || []).map((c) => ({ ...c }));

  const cache = storedCredCache(env);
  const hit = cache.get(providerId);
  if (hit && Date.now() - hit.ts < STORED_CRED_TTL_MS) return hit.data;

  const raw = await kv.get("credentials_" + providerId);
  let result: ProviderCredential[] = [];
  if (raw) {
  try {
  const parsed = JSON.parse(raw) as ProviderCredential[];
  if (Array.isArray(parsed)) {
  result = parsed
  .map((item, idx) => normalizeCredentialEntry(item, idx))
  .filter((item): item is ProviderCredential => Boolean(item));
  cache.set(providerId, { data: result, ts: Date.now() });
  return result;
  }
  } catch {}
  }
  const legacy = await kv.get(KV_CUSTOM_KEYS_PREFIX + providerId);
  result = (legacy || "")
  .split(",")
  .map((apiKey) => apiKey.trim())
  .filter(Boolean)
  .map((apiKey, idx) => ({ apiKey, priority: idx + 1, enabled: true }));
  cache.set(providerId, { data: result, ts: Date.now() });
  return result;
}

/**
 * Batch-fetches stored credentials for many providers in at most two KV bulk
 * reads (`credentials_<id>`, plus legacy `keys_<id>` only for missing IDs) and
 * warms the per-env `storedCredCaches` so subsequent `getStoredProviderCredentials`
 * / `getProviderCredentials` calls hit memory with 0 extra KV reads.
 */
export async function batchGetStoredProviderCredentials(
  env: EnvBindings,
  providerIds: string[],
): Promise<Map<string, ProviderCredential[]>> {
  const result = new Map<string, ProviderCredential[]>();
  const normalizedIds = Array.from(
    new Set(providerIds.map((id) => normalizeProviderId(id)).filter(Boolean)),
  );
  if (normalizedIds.length === 0) return result;

  const kv = env.OMNI_KEYS;
  if (!kv) {
    for (const id of normalizedIds) {
      result.set(id, (inMemoryCredentials[id] || []).map((c) => ({ ...c })));
    }
    return result;
  }

  const credCache = storedCredCache(env);
  const now = Date.now();
  const toFetch: string[] = [];
  for (const id of normalizedIds) {
    const hit = credCache.get(id);
    if (hit && now - hit.ts < STORED_CRED_TTL_MS) {
      result.set(id, hit.data);
    } else {
      toFetch.push(id);
    }
  }
  if (toFetch.length === 0) return result;

  const bulkKv = kv as unknown as BulkKvGet;
  try {
    const first = await getMany(
      bulkKv,
      toFetch.map((id) => "credentials_" + id),
    );
    // Real KV bulk get returns a Map with every requested key (string | null).
    // If a stub KV only supports single-key get(), `first` is empty — leave
    // cache untouched so callers fall back to `getStoredProviderCredentials`.
    if (first.size === 0) return result;

    const fetchedAt = Date.now();
    const missingForLegacy: string[] = [];
    for (const id of toFetch) {
      const raw = first.get("credentials_" + id);
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as ProviderCredential[];
          if (Array.isArray(parsed)) {
            const creds = parsed
              .map((item, idx) => normalizeCredentialEntry(item, idx))
              .filter((item): item is ProviderCredential => Boolean(item));
            credCache.set(id, { data: creds, ts: fetchedAt });
            result.set(id, creds);
            continue;
          }
        } catch {}
      }
      missingForLegacy.push(id);
    }

    if (missingForLegacy.length > 0) {
      const legacy = await getMany(
        bulkKv,
        missingForLegacy.map((id) => KV_CUSTOM_KEYS_PREFIX + id),
      );
      if (legacy.size > 0) {
        const legacyTs = Date.now();
        for (const id of missingForLegacy) {
          const rawLegacy = legacy.get(KV_CUSTOM_KEYS_PREFIX + id);
          const creds: ProviderCredential[] = (rawLegacy || "")
            .split(",")
            .map((apiKey) => apiKey.trim())
            .filter(Boolean)
            .map((apiKey, idx) => ({ apiKey, priority: idx + 1, enabled: true }));
          credCache.set(id, { data: creds, ts: legacyTs });
          result.set(id, creds);
        }
      }
    }
  } catch {
    // Bulk read unavailable or failed: leave uncached so individual reads fall back safely.
  }

  return result;
}

function normalizeCredentialPriorities(
  list: ProviderCredential[],
  preferredIds: Set<string> = new Set()
): ProviderCredential[] {
  return list
    .map((item, idx) => ({
      item,
      idx,
      priority:
        typeof item.priority === "number" && Number.isFinite(item.priority)
          ? Math.max(1, Math.floor(item.priority))
          : idx + 1,
      preferred: Boolean(
        (item.id && preferredIds.has(item.id)) || preferredIds.has(item.apiKey)
      ),
    }))
    .sort((a, b) => {
      if (a.priority !== b.priority) return a.priority - b.priority;
      if (a.preferred !== b.preferred) return a.preferred ? -1 : 1;
      return a.idx - b.idx;
    })
    .map((entry, idx) => ({
      ...entry.item,
      priority: idx + 1,
    }));
}

export async function setStoredProviderCredentials(
  env: EnvBindings,
  providerId: string,
  credentials: ProviderCredential[],
  preferredIds: Set<string> = new Set()
): Promise<void> {
  providerId = normalizeProviderId(providerId);
  notifyCredentialsChanged(providerId);
  const kv = env.OMNI_KEYS;
  const clean = credentials
    .map((item, idx): ProviderCredential | null => {
      const norm = normalizeCredentialEntry(item, idx);
      if (!norm) return null;
      return {
        ...norm,
        id: norm.id || crypto.randomUUID().replace(/-/g, "").slice(0, 12),
        createdAt: norm.createdAt || new Date().toISOString(),
      };
    })
    .filter((item): item is ProviderCredential => Boolean(item));
  const deduped = Array.from(new Map(clean.map((item) => [item.apiKey, item])).values());
  const unique = normalizeCredentialPriorities(deduped, preferredIds);
  if (!kv) {
    inMemoryCredentials[providerId] = unique;
  } else if (unique.length === 0) {
    inMemoryCredentials[providerId] = [];
    await Promise.all([kv.delete("credentials_" + providerId), kv.delete(KV_CUSTOM_KEYS_PREFIX + providerId)]);
  } else {
    inMemoryCredentials[providerId] = unique;
    await Promise.all([
      kv.put("credentials_" + providerId, JSON.stringify(unique)),
      kv.put(KV_CUSTOM_KEYS_PREFIX + providerId, Array.from(new Set(unique.map((item) => item.apiKey))).join(",")),
    ]);
  }
  const isCustomProvider = Boolean(cache?.data?.customProviders?.[providerId]);
  if (isCustomProvider) {
    await mutateAdminConfig(env, (cfg) => {
      if (cfg.customProviders[providerId]) cfg.customProviders[providerId].apiKeys = unique.map((item) => item.apiKey);
    });
  } else {
    invalidateCache();
  }
}

export async function getCustomProviderKeys(env: EnvBindings, providerId: string): Promise<string[]> {
  return (await getStoredProviderCredentials(env, providerId)).map((item) => item.apiKey);
}

export async function setCustomProviderKeys(env: EnvBindings, providerId: string, keys: string[]): Promise<void> {
  await setStoredProviderCredentials(env, providerId, keys.map((apiKey) => ({ apiKey })));
}

export async function appendProviderCredentials(
  env: EnvBindings,
  providerId: string,
  newCredentials: ProviderCredential[]
): Promise<ProviderCredential[]> {
  providerId = normalizeProviderId(providerId);
  const ownCredentials: ProviderCredential[] = [];
  const rerouted: Record<string, ProviderCredential[]> = {};

  for (const item of newCredentials) {
    let key = (item.apiKey || "").trim();
    if (!key) continue;
    if (/^Q\.Ab8/i.test(key)) {
      key = "A" + key;
    }
    const entry: ProviderCredential = {
      ...item,
      apiKey: key,
      enabled: item.enabled !== false,
    };
    if (providerId === "gemini" && key.startsWith("gsk_")) {
      (rerouted["groq"] ||= []).push(entry);
      continue;
    }
    if (providerId === "groq" && (/^AQ\./i.test(key) || key.startsWith("AIza"))) {
      (rerouted["gemini"] ||= []).push(entry);
      continue;
    }
    ownCredentials.push(entry);
  }

  for (const [targetProvider, creds] of Object.entries(rerouted)) {
    await appendProviderCredentials(env, targetProvider, creds);
  }

  const existing = await getStoredProviderCredentials(env, providerId);
  if (ownCredentials.length === 0) {
    return existing;
  }
  const maxPriority = existing.reduce((max, c, idx) => Math.max(max, c.priority ?? idx + 1), 0);
  const byKey = new Map<string, ProviderCredential>();
  existing.forEach((item, idx) => {
    byKey.set(item.apiKey, {
      ...item,
      priority: item.priority ?? idx + 1,
      enabled: item.enabled !== false,
    });
  });
  let nextPriority = maxPriority + 1;
  const preferredIds = new Set<string>();
  for (const item of ownCredentials) {
    const prev = byKey.get(item.apiKey);
    if (prev) {
      if (typeof item.priority === "number") preferredIds.add(prev.id || prev.apiKey);
      byKey.set(item.apiKey, {
        ...prev,
        ...(item.name ? { name: item.name } : {}),
        ...(typeof item.priority === "number" ? { priority: item.priority } : {}),
        ...(typeof item.enabled === "boolean" ? { enabled: item.enabled } : {}),
        ...(typeof item.proxyPoolId === "string"
          ? item.proxyPoolId.trim()
            ? { proxyPoolId: item.proxyPoolId.trim() }
            : { proxyPoolId: undefined }
          : {}),
      });
    } else {
      const id = item.id || crypto.randomUUID().replace(/-/g, "").slice(0, 12);
      if (typeof item.priority === "number") preferredIds.add(id);
      byKey.set(item.apiKey, {
        ...item,
        id,
        priority: typeof item.priority === "number" ? item.priority : nextPriority++,
        enabled: item.enabled !== false,
        createdAt: item.createdAt || new Date().toISOString(),
      });
    }
  }
  const merged = Array.from(byKey.values());
  await setStoredProviderCredentials(env, providerId, merged, preferredIds);
  return await getStoredProviderCredentials(env, providerId);
}

export async function updateProviderCredential(
  env: EnvBindings,
  providerId: string,
  target: { id?: string; index?: number },
  patch: {
    name?: string;
    priority?: number;
    enabled?: boolean;
    apiKey?: string;
    proxyPoolId?: string;
    disabledReason?: string;
  }
): Promise<ProviderCredential[] | null> {
  providerId = normalizeProviderId(providerId);
  const existing = await getStoredProviderCredentials(env, providerId);
  const targetIdx = existing.findIndex((item, idx) => {
    if (target.id && (item.id === target.id || `idx_${idx}` === target.id)) return true;
    if (typeof target.index === "number" && idx === target.index) return true;
    return false;
  });
  if (targetIdx === -1) return null;

  const current = existing[targetIdx];
  const nextApiKey = typeof patch.apiKey === "string" && patch.apiKey.trim() ? patch.apiKey.trim() : current.apiKey;
  const preferredIds = new Set<string>();
  if (typeof patch.priority === "number" && Number.isFinite(patch.priority)) {
    preferredIds.add(current.id || nextApiKey);
  }
  const updated = existing.map((item, idx) => {
    if (idx !== targetIdx) return item;
    // Record why/when a connection was switched off so the UI can explain a
    // disabled credential instead of showing a bare "Disabled" switch.
    const disabledFields =
      typeof patch.enabled === "boolean"
        ? patch.enabled
          ? { disabledReason: undefined, disabledAt: undefined }
          : {
              disabledReason: patch.disabledReason?.trim() || "Disabled manually",
              disabledAt: new Date().toISOString(),
            }
        : {};
    return {
      ...item,
      apiKey: nextApiKey,
      ...(patch.name !== undefined ? { name: patch.name.trim() || undefined } : {}),
      ...(typeof patch.priority === "number" && Number.isFinite(patch.priority)
        ? { priority: Math.max(1, Math.floor(patch.priority)) }
        : {}),
      ...(typeof patch.enabled === "boolean" ? { enabled: patch.enabled } : {}),
      ...disabledFields,
      ...(patch.proxyPoolId !== undefined
        ? patch.proxyPoolId.trim()
          ? { proxyPoolId: patch.proxyPoolId.trim() }
          : { proxyPoolId: undefined }
        : {}),
    };
  });
  await setStoredProviderCredentials(env, providerId, updated, preferredIds);
  return await getStoredProviderCredentials(env, providerId);
}

export async function reorderProviderCredentials(
  env: EnvBindings,
  providerId: string,
  updates: Array<{ id?: string; index?: number; priority: number }>
): Promise<ProviderCredential[]> {
  providerId = normalizeProviderId(providerId);
  const existing = await getStoredProviderCredentials(env, providerId);
  const next = existing.map((item, idx) => {
    const match = updates.find(
      (u) => (u.id && (item.id === u.id || `idx_${idx}` === u.id)) || (typeof u.index === "number" && u.index === idx)
    );
    if (!match) return item;
    return {
      ...item,
      priority: Math.max(1, Math.floor(match.priority)),
    };
  });
  next.sort((a, b) => (a.priority ?? 999) - (b.priority ?? 999));
  await setStoredProviderCredentials(env, providerId, next);
  return await getStoredProviderCredentials(env, providerId);
}

export async function appendProviderKeys(env: EnvBindings, providerId: string, newKeys: string[]): Promise<string[]> {
  return (await appendProviderCredentials(env, providerId, newKeys.map((apiKey) => ({ apiKey })))).map((item) => item.apiKey);
}

export async function removeProviderKeys(env: EnvBindings, providerId: string, keysToRemove: string[]): Promise<string[]> {
  providerId = normalizeProviderId(providerId);
  const removeSet = new Set(keysToRemove.map((key) => key.trim()));
  const remaining = (await getStoredProviderCredentials(env, providerId)).filter((item) => !removeSet.has(item.apiKey));
  await setStoredProviderCredentials(env, providerId, remaining);
  return remaining.map((item) => item.apiKey);
}

export async function removeProviderKeyByIndex(env: EnvBindings, providerId: string, index: number): Promise<string[]> {
  providerId = normalizeProviderId(providerId);
  const existing = await getStoredProviderCredentials(env, providerId);
  const remaining = existing.filter((_, idx) => idx !== index);
  await setStoredProviderCredentials(env, providerId, remaining);
  return remaining.map((item) => item.apiKey);
}

export async function setProviderBaseUrl(
  env: EnvBindings,
  providerId: string,
  baseUrl?: string
): Promise<AdminConfig> {
  return mutateAdminConfig(env, (cfg) => {
    if (!cfg.providerBaseUrls) cfg.providerBaseUrls = {};
    const trimmed = (baseUrl || "").trim();
    if (trimmed) {
      cfg.providerBaseUrls[providerId] = trimmed;
    } else {
      delete cfg.providerBaseUrls[providerId];
    }
    if (cfg.customProviders[providerId] && trimmed) {
      cfg.customProviders[providerId].baseUrl = trimmed;
    }
  });
}

export async function setProviderProxyUrl(
  env: EnvBindings,
  providerId: string,
  proxyUrl?: string
): Promise<AdminConfig> {
  providerId = normalizeProviderId(providerId);
  return mutateAdminConfig(env, (cfg) => {
    if (!cfg.providerProxyUrls) cfg.providerProxyUrls = {};
    const trimmed = (proxyUrl || "").trim();
    if (trimmed) {
      cfg.providerProxyUrls[providerId] = trimmed;
    } else {
      delete cfg.providerProxyUrls[providerId];
    }
  });
}

function normalizeProxyEntry(item: Partial<ProxyEntry>, fallbackIndex = 0): ProxyEntry | null {
  const url = typeof item.url === "string" ? item.url.trim() : "";
  if (!url) return null;
  return {
    id: item.id?.trim() || crypto.randomUUID().replace(/-/g, "").slice(0, 10),
    url,
    ...(typeof item.label === "string" && item.label.trim() ? { label: item.label.trim() } : {}),
    enabled: item.enabled !== false,
  };
}

export async function upsertProxyPool(
  env: EnvBindings,
  input: {
    id?: string;
    name: string;
    enabled?: boolean;
    entries?: Array<Partial<ProxyEntry>>;
    /** Omit to keep the stored value; `""` clears it. */
    relayUrl?: string;
  }
): Promise<ProxyPool> {
  const now = new Date().toISOString();
  const existingId = input.id?.trim();
  let saved: ProxyPool | null = null;

  await mutateAdminConfig(env, (cfg) => {
    if (!cfg.proxyPools) cfg.proxyPools = {};
    const id = existingId || `pool_${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;
    const prev = cfg.proxyPools[id];
    const previousEntries = new Map((prev?.entries || []).map((entry) => [entry.id, entry]));
    const entries = (input.entries || [])
      .map((entry) => {
        const normalized = normalizeProxyEntry(entry);
        if (!normalized) return null;
        const previous = previousEntries.get(normalized.id);
        // The dashboard masks proxy credentials. A masked URL means the secret
        // was not changed, so keep the stored URL instead of saving asterisks.
        // The dashboard also renders `••••` for credentials, and a saved entry
        // is resent unchanged when edited (P2-22): either marker restores the
        // stored value. An empty URL on a saved entry keeps it as well, so a
        // cleared field can never wipe a working proxy.
        const restorable = previous && (normalized.url.includes("***") || normalized.url.includes("%2A%2A%2A") || normalized.url.includes("••••"));
        if (restorable) {
          normalized.url = previous.url;
        }
        return normalized;
      })
      .filter((entry): entry is ProxyEntry => Boolean(entry));
    // Every caller that rebuilds a pool (create, update, toggle) must carry
    // `relayUrl` through, or toggling a pool would silently drop it.
    const relayUrl =
      input.relayUrl === undefined ? prev?.relayUrl : input.relayUrl.trim() || undefined;
    const pool: ProxyPool = {
      id,
      name: input.name.trim() || prev?.name || "Proxy Pool",
      entries,
      enabled: typeof input.enabled === "boolean" ? input.enabled : prev?.enabled !== false,
      ...(relayUrl ? { relayUrl } : {}),
      createdAt: prev?.createdAt || now,
      updatedAt: now,
    };
    cfg.proxyPools[id] = pool;
    saved = pool;
  });

  return saved as unknown as ProxyPool;
}

export async function deleteProxyPool(env: EnvBindings, poolId: string): Promise<boolean> {
  let removed = false;
  await mutateAdminConfig(env, (cfg) => {
    if (cfg.proxyPools?.[poolId]) {
      delete cfg.proxyPools[poolId];
      removed = true;
    }
    for (const [providerId, assignment] of Object.entries(cfg.proxyAssignments || {})) {
      if (assignment.poolId === poolId) {
        delete cfg.proxyAssignments![providerId];
      }
    }
  });
  return removed;
}

export async function setProviderProxyAssignment(
  env: EnvBindings,
  providerId: string,
  assignment: { poolId?: string; strategy?: ProxyStrategy } | null
): Promise<AdminConfig> {
  providerId = normalizeProviderId(providerId);
  return mutateAdminConfig(env, (cfg) => {
    if (!cfg.proxyAssignments) cfg.proxyAssignments = {};
    const poolId = (assignment?.poolId || "").trim();
    const strategy: ProxyStrategy =
      assignment?.strategy === "none" || assignment?.strategy === "random"
        ? assignment.strategy
        : "round-robin";
    if (!poolId) {
      delete cfg.proxyAssignments[providerId];
    } else {
      cfg.proxyAssignments[providerId] = { poolId, strategy };
    }
  });
}

export async function setProxyRelayUrl(env: EnvBindings, relayUrl?: string): Promise<AdminConfig> {
  return mutateAdminConfig(env, (cfg) => {
    cfg.gatewaySettings = { ...(cfg.gatewaySettings || {}) };
    const trimmed = (relayUrl || "").trim();
    if (trimmed) cfg.gatewaySettings.proxyRelayUrl = trimmed;
    else delete cfg.gatewaySettings.proxyRelayUrl;
  });
}
