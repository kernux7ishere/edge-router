import type { EnvBindings } from "@/types/provider";
import { ANTIGRAVITY_PUBLIC_CONFIG } from "@/config/constants";
import { normalizeProviderId } from "@/config/providerAliases";
import { getStaticCatalog, listAllAvailableModels } from "@/config/modelRegistry";
import { PROVIDER_REGISTRY } from "@/config/providers";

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
  /** IDs of built-in default combos deliberately deleted by the admin — prevents resurrection on merge. */
  _deletedDefaultCombos: string[];
  /**
   * Set when the admin's default combos were generated with keyless-only steps.
   * Those values are stored as real combos, so they are refreshed once on the
   * next config read to the keyless-aware definition (see mergeCombos).
   */
  _keylessCombosMigrated?: boolean;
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

// ---------------------------------------------------------------------------
// Built-in default combos
// ---------------------------------------------------------------------------

/**
 * Default combos offered in "unrestricted" mode (all steps routable). Editable
 * combos stored in the config are never rewritten; these are only defaults.
 */
const STATIC_COMBO_DEFINITIONS: Record<string, ComboConfig> = {
  "omni-code": {
    id: "omni-code",
    name: "Omni Code Specialist",
    description: "Smart routing for coding and software engineering tasks",
    strategy: "priority",
    targets: [
      { provider: "gemini", model: "gemini-3.8-flash", priority: 1 },
      { provider: "groq", model: "qwen-2.5-coder-32b", priority: 2 },
      { provider: "cloudflare-ai", model: "@cf/qwen/qwen2.5-coder-32b-instruct", priority: 3 },
    ],
    enabled: true,
  },
  "omni-fast": {
    id: "omni-fast",
    name: "Omni Ultra Fast",
    description: "Minimum latency routing with fast lightweight models",
    strategy: "priority",
    targets: [
      { provider: "groq", model: "llama-3.1-8b-instant", priority: 1 },
      { provider: "cloudflare-ai", model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast", priority: 2 },
      { provider: "gemini", model: "gemini-3.8-flash", priority: 3 },
    ],
    enabled: true,
  },
};

/**
 * Same combos restricted to steps that need no API key (Workers AI binding,
 * OpenRouter/Pollinations free tiers, etc.). Used for the generic model
 * catalog, which is built without the admin config and cannot know which
 * providers actually have credentials; such steps must not be dead ends.
 */
const KEYLESS_COMBO_DEFINITIONS: Record<string, ComboConfig> = {
  "omni-code": {
    id: "omni-code",
    name: "Omni Code Specialist",
    description: "Smart routing for coding and software engineering tasks",
    strategy: "priority",
    targets: [
      { provider: "cloudflare-ai", model: "@cf/qwen/qwen2.5-coder-32b-instruct", priority: 1 },
      { provider: "openrouter", model: "deepseek/deepseek-r1:free", priority: 2 },
      { provider: "pollinations", model: "openai/gpt-oss-20b", priority: 3 },
    ],
    enabled: true,
  },
  "omni-fast": {
    id: "omni-fast",
    name: "Omni Ultra Fast",
    description: "Minimum latency routing with fast lightweight models",
    strategy: "priority",
    targets: [
      { provider: "cloudflare-ai", model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast", priority: 1 },
      { provider: "pollinations", model: "openai", priority: 2 },
      { provider: "openrouter", model: "meta-llama/llama-3.3-70b-instruct:free", priority: 3 },
    ],
    enabled: true,
  },
};

/** Providers that need no API key; their steps always have a usable credential. */
export const KEYLESS_COMBO_PROVIDERS = new Set([
  "cloudflare-ai",
  "pollinations",
  "openrouter",
]);

const PROVIDER_PRIORITY_FREE = [
  "antigravity",
  "gemini",
  "cloudflare-ai",
  "groq",
  "cerebras",
  "sambanova",
  "openrouter",
  "pollinations",
];

const PROVIDER_PRIORITY_TOOLS = [
  "gemini",
  "antigravity",
  "alibaba",
  "deepseek",
  "groq",
  "cerebras",
  "cloudflare-ai",
  "openrouter",
];

// O(1) priority lookups instead of `indexOf` inside sort comparators.
const PROVIDER_PRIORITY_FREE_INDEX = new Map(PROVIDER_PRIORITY_FREE.map((id, i) => [id, i]));
const PROVIDER_PRIORITY_TOOLS_INDEX = new Map(PROVIDER_PRIORITY_TOOLS.map((id, i) => [id, i]));

/**
 * Signature of every AdminConfig field that affects the derived model list /
 * default combos. Used to memoize `listAllAvailableModels` and
 * `buildDefaultCombos`, which otherwise rebuilds the whole provider /
 * 500+ model catalog on every config cache miss (and every request after the
 * 5s TTL, plus every admin write).
 */
function deriveModelConfigSignature(cfg?: Partial<AdminConfig>): string {
  if (!cfg) return "";
  return [
    JSON.stringify(cfg.providerStates ?? {}),
    JSON.stringify(cfg.customModels ?? {}),
    JSON.stringify(cfg.modelStates ?? {}),
    JSON.stringify(cfg.removedModels ?? {}),
    JSON.stringify(cfg.customProviders ?? {}),
  ].join("|");
}


const defaultCombosCache = new Map<string, Record<string, ComboConfig>>();
// Identity front-cache for the shared request config (see store.getAdminConfigShared).
const defaultCombosByConfig = new WeakMap<object, Record<string, ComboConfig>>();

export function buildDefaultCombos(adminCfg?: Partial<AdminConfig>): Record<string, ComboConfig> {
  // Memoize: this is called from mergeCombos() on every config cache miss and
  // rebuilds two full sorts over the whole catalog.
  if (adminCfg) {
    const byIdentity = defaultCombosByConfig.get(adminCfg);
    if (byIdentity) return byIdentity;
  }
  const cacheKey = deriveModelConfigSignature(adminCfg);
  const cachedCombos = defaultCombosCache.get(cacheKey);
  if (cachedCombos) {
    if (adminCfg) defaultCombosByConfig.set(adminCfg, cachedCombos);
    return cachedCombos;
  }

  const allModels = listAllAvailableModels(adminCfg as AdminConfig | undefined);
  // Custom providers are listed with their canonical `provider/model` id, and
  // combo targets are stored as the bare model ("provider" is a separate
  // field), so strip the provider prefix back off here.
  const bareModel = (providerId: string, modelId: string): string => {
    const prefix = `${providerId}/`;
    return modelId.startsWith(prefix) ? modelId.slice(prefix.length) : modelId;
  };

  const sortedFree = allModels
    .filter((m) => m.pricing?.free_tier === true)
    .sort((a, b) => {
      const pa = PROVIDER_PRIORITY_FREE_INDEX.get(a.providerId) ?? 999;
      const pb = PROVIDER_PRIORITY_FREE_INDEX.get(b.providerId) ?? 999;
      return pa - pb;
    });

  const freeModels: typeof allModels = [];
  const freeCounts: Record<string, number> = {};
  for (const m of sortedFree) {
    const count = freeCounts[m.providerId] || 0;
    if (count < 2) {
      freeModels.push(m);
      freeCounts[m.providerId] = count + 1;
      if (freeModels.length >= 6) break;
    }
  }

  const freeTargets: ComboTarget[] =
    freeModels.length > 0
      ? freeModels.map((m, i) => ({
          provider: m.providerId,
          model: bareModel(m.providerId, m.modelId),
          priority: i + 1,
        }))
      : [
          { provider: "gemini", model: "gemini-3.8-flash", priority: 1 },
          { provider: "cloudflare-ai", model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast", priority: 2 },
          { provider: "groq", model: "llama-3.3-70b-versatile", priority: 3 },
        ];

  const sortedTools = allModels
    .filter(
      (m) =>
        m.capabilities?.tools === true &&
        (m.pricing?.free_tier === true || (m.pricing?.input_per_million ?? 999) <= 1.0),
    )
    .sort((a, b) => {
      const pa = PROVIDER_PRIORITY_TOOLS_INDEX.get(a.providerId) ?? 999;
      const pb = PROVIDER_PRIORITY_TOOLS_INDEX.get(b.providerId) ?? 999;
      return pa - pb;
    });

  const toolsModels: typeof allModels = [];
  const toolsCounts: Record<string, number> = {};
  for (const m of sortedTools) {
    const count = toolsCounts[m.providerId] || 0;
    if (count < 2) {
      toolsModels.push(m);
      toolsCounts[m.providerId] = count + 1;
      if (toolsModels.length >= 6) break;
    }
  }

  const toolsTargets: ComboTarget[] =
    toolsModels.length > 0
      ? toolsModels.map((m, i) => ({
          provider: m.providerId,
          model: bareModel(m.providerId, m.modelId),
          priority: i + 1,
        }))
      : [
          { provider: "gemini", model: "gemini-2.5-flash", priority: 1 },
          { provider: "groq", model: "llama-3.3-70b-versatile", priority: 2 },
        ];

  const result: Record<string, ComboConfig> = {
    "omni-free": {
      id: "omni-free",
      name: "Omni Free Tier",
      description: "Automatic cascade of high-quality free-tier models",
      strategy: "priority",
      targets: freeTargets,
      enabled: true,
    },
    "omni-best-tools": {
      id: "omni-best-tools",
      name: "Omni Best Tools",
      description: "Low-cost models with native tool calling support",
      strategy: "priority",
      targets: toolsTargets,
      enabled: true,
    },
    ...(adminCfg ? STATIC_COMBO_DEFINITIONS : KEYLESS_COMBO_DEFINITIONS),
  };

  defaultCombosCache.set(cacheKey, result);
  if (adminCfg) defaultCombosByConfig.set(adminCfg, result);
  return result;
}

const DEFAULT_COMBOS: Record<string, ComboConfig> = buildDefaultCombos();
export { DEFAULT_COMBOS };

const DEFAULT_ADMIN_CONFIG: AdminConfig = {
  version: 4,
  _seq: 0,
  _deletedDefaultCombos: [],
  _keylessCombosMigrated: false,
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
let cache: { data: AdminConfig; ts: number } | null = null;

function cloneConfig(cfg: AdminConfig): AdminConfig {
  return JSON.parse(JSON.stringify(cfg));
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
  const deep = <T>(value: T): T => (value == null ? value : JSON.parse(JSON.stringify(value)));
  return {
    ...cfg,
    _deletedDefaultCombos: [...(cfg._deletedDefaultCombos ?? [])],
    _keylessCombosMigrated: cfg._keylessCombosMigrated === true,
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

function sameComboTargets(a: ComboTarget[], b: ComboTarget[]): boolean {
  if (a.length !== b.length) return false;
  const norm = (list: ComboTarget[]) =>
    list.map((t) => `${t.provider}/${t.model}`).sort().join("|");
  return norm(a) === norm(b);
}

/**
 * Default combos are regenerated from defaults on every read; those saved by
 * an older build can point at providers that need a credential the admin never
 * configured (e.g. groq/gemini in the keyless-only catalog). Such a combo is
 * refreshed to the new default only when the admin never customized it.
 */
function shouldRefreshDefaultCombo(
  id: string,
  next: ComboConfig | undefined,
  current: ComboConfig | undefined
): boolean {
  if (!next || !current) return false;
  if (current.enabled !== next.enabled) return false;
  if ((current.name || "") !== (next.name || "")) return false;
  return sameComboTargets(current.targets || [], next.targets || []);
}

function mergeCombos(p: Partial<AdminConfig>): Record<string, ComboConfig> {
  const deleted = new Set<string>(p._deletedDefaultCombos ?? []);
  const dynamicDefaults = buildDefaultCombos(p);
  const base: Record<string, ComboConfig> = {};
  for (const [id, cfg] of Object.entries(dynamicDefaults)) {
    if (!deleted.has(id)) base[id] = cfg;
  }
  const stored: Record<string, ComboConfig> = { ...(p.combos ?? {}) };
  // Defaults generated from the config-less (keyless-only) catalog were saved
  // as real combos; when the config is available, swap untouched ones back to
  // the keyless-aware definition so they never lead with a dead step.
  if (p._keylessCombosMigrated) {
    for (const [id, def] of Object.entries(KEYLESS_COMBO_DEFINITIONS)) {
      if (shouldRefreshDefaultCombo(id, base[id], stored[id])) {
        stored[id] = { ...base[id] };
      }
    }
  }
  return { ...base, ...stored };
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
async function loadAdminConfig(env: EnvBindings): Promise<AdminConfig> {
  const now = Date.now();
  if (cache && now - cache.ts < CACHE_TTL_MS) return cache.data;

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
        _deletedDefaultCombos: p._deletedDefaultCombos ?? [],
        _keylessCombosMigrated: p._keylessCombosMigrated === true,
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

      // One-time refresh of default combos that were generated from the
      // keyless-only catalog and saved before the keyless-aware defaults
      // existed. Only untouched combos are replaced (see mergeCombos).
      if (!merged._keylessCombosMigrated) {
        const keylessDefaults = Object.keys(KEYLESS_COMBO_DEFINITIONS);
        const changed = keylessDefaults.some(
          (id) =>
            merged.combos?.[id] &&
            !p._deletedDefaultCombos?.includes(id) &&
            shouldRefreshDefaultCombo(id, buildDefaultCombos(merged)[id], merged.combos[id])
        );
        if (changed && kv) {
          const stored = { ...(p.combos ?? {}) };
          const defaults = buildDefaultCombos(merged);
          for (const id of keylessDefaults) {
            if (stored[id] && shouldRefreshDefaultCombo(id, defaults[id], stored[id])) {
              stored[id] = { ...defaults[id] };
            }
          }
          merged.combos = stored;
        }
        merged._keylessCombosMigrated = true;
        needsPersist = true;
      }

      // Never `put` on the read path: `GET /api/admin/config` (the dashboard
      // boot) must not rewrite the config, or a concurrent admin edit can be
      // dropped by the `_seq` compare-and-set in `mutateAdminConfig`. The
      // migration flags are persisted by the next real write instead.
      if (needsPersist) syncPendingMigration(env, merged);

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
 * Migration flags produced by a read (`_keylessCombosMigrated`, version bump)
 * are written with the *next* config mutation, outside of any read.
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
    _keylessCombosMigrated: cfg._keylessCombosMigrated ?? pending._keylessCombosMigrated,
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

export async function saveAdminConfig(env: EnvBindings, cfg: AdminConfig): Promise<void> {
  const kv = env.OMNI_KEYS;
  cfg = takePendingMigration(env, cfg);
  if (kv) await kv.put(KV_ADMIN_KEY, JSON.stringify(cfg));
  cache = { data: cloneConfig(cfg), ts: Date.now() };
}

export async function mutateAdminConfig(
  env: EnvBindings,
  mutator: (cfg: AdminConfig) => void,
  maxRetries = 3
): Promise<AdminConfig> {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    invalidateCache();
    const cfg = await getAdminConfig(env);
    const seqBefore = cfg._seq;
    cfg._seq = seqBefore + 1;
    mutator(cfg);

    if (env.OMNI_KEYS && attempt < maxRetries) {
      const check = await env.OMNI_KEYS.get(KV_ADMIN_KEY);
      if (check) {
        try {
          const onDisk = (JSON.parse(check) as Partial<AdminConfig>)._seq ?? 0;
          if (onDisk !== seqBefore) continue;
        } catch {}
      }
    }

    await saveAdminConfig(env, cfg);
    return cfg;
  }
  invalidateCache();
  const cfg = await getAdminConfig(env);
  cfg._seq = (cfg._seq ?? 0) + 1;
  mutator(cfg);
  await saveAdminConfig(env, cfg);
  return cfg;
}

export async function deleteCombo(env: EnvBindings, comboId: string): Promise<void> {
  await mutateAdminConfig(env, (cfg) => {
    if (DEFAULT_COMBOS[comboId] !== undefined && !cfg._deletedDefaultCombos.includes(comboId)) {
      cfg._deletedDefaultCombos.push(comboId);
    }
    delete cfg.combos[comboId];
  });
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
        if (previous && (normalized.url.includes("***") || normalized.url.includes("%2A%2A%2A"))) {
          normalized.url = previous.url;
        }
        return normalized;
      })
      .filter((entry): entry is ProxyEntry => Boolean(entry));
    const pool: ProxyPool = {
      id,
      name: input.name.trim() || prev?.name || "Proxy Pool",
      entries,
      enabled: typeof input.enabled === "boolean" ? input.enabled : prev?.enabled !== false,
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
