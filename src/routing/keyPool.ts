import type { EnvBindings } from "@/types/provider";
import { getStoredProviderCredentials, onCredentialsChanged } from "@/admin/store";
import type { ProviderCredential, KeyStrategy } from "@/admin/store";
import { normalizeProviderId } from "@/config/providerAliases";

const keyRotationIndex: Record<string, number> = {};
const keyCooldowns: Map<string, number> = new Map();
const KV_COOLDOWN_PREFIX = "cooldown:";
/** Short per-KV negative cache for healthy keys (avoids 2 KV reads per request). */
const HEALTHY_KEY_CACHE_MS = 5_000;
const healthyCooldownByKv = new WeakMap<object, Map<string, number>>();
const knownHealthyCooldownMaps = new Set<Map<string, number>>();
const textEncoder = new TextEncoder();

function healthyCacheFor(kv: KVNamespace): Map<string, number> {
  let map = healthyCooldownByKv.get(kv as unknown as object);
  if (!map) {
    map = new Map();
    healthyCooldownByKv.set(kv as unknown as object, map);
    knownHealthyCooldownMaps.add(map);
  }
  return map;
}

// Key cooldowns are stored under a SHA-256 digest of the API key, never under
// the raw key: KV listings (and anything that dumps the namespace) must not
// leak secrets. `providerId` on each entry scopes the credential-change clear.
const markedKeys = new Map<string, string>(); // apiKey -> providerId ("" = unknown)
const markedModelIds = new Map<string, string>(); // `<digest>:<model>` -> providerId
/** Stores seen by a cooldown write, so the change hook can reach their KV. */
const knownCooldownEnvs = new Set<EnvBindings>();

function environmentCredentials(env: EnvBindings, providerId: string): ProviderCredential[] {
  const normId = normalizeProviderId(providerId);
  const e = env as any;
  const envKeyMap: Record<string, string | undefined> = {
    alibaba: env.ALIBABA_API_KEYS || e.ALIBABA_API_KEY || e.DASHSCOPE_API_KEY,
    gemini: env.GEMINI_API_KEYS || e.GEMINI_API_KEY,
    groq: env.GROQ_API_KEYS || e.GROQ_API_KEY,
    cerebras: env.CEREBRAS_API_KEYS || e.CEREBRAS_API_KEY,
    sambanova: env.SAMBANOVA_API_KEYS || e.SAMBANOVA_API_KEY,
    mistral: env.MISTRAL_API_KEYS || e.MISTRAL_API_KEY,
    openrouter: env.OPENROUTER_API_KEYS || e.OPENROUTER_API_KEY,
    deepseek: env.DEEPSEEK_API_KEYS || e.DEEPSEEK_API_KEY,
    pollinations: env.POLLINATIONS_API_KEYS || e.POLLINATIONS_API_KEY,
    tavily: env.TAVILY_API_KEYS || e.TAVILY_API_KEY,
    serper: env.SERPER_API_KEYS || e.SERPER_API_KEY,
    firecrawl: env.FIRECRAWL_API_KEYS || env.FIRECRAWL_API_KEY,
    exa: e.EXA_API_KEY,
    "jina-reader": e.JINA_API_KEY || e.JINA_READER_API_KEY,
    nvidia: e.NVIDIA_API_KEYS || e.NVIDIA_API_KEY,
  };

  let raw = envKeyMap[normId] || envKeyMap[providerId];
  if (!raw) {
    const cleanId = normId.toUpperCase().replace(/[^A-Z0-9]/g, "_");
    raw = e[cleanId + "_API_KEYS"] || e[cleanId + "_API_KEY"] || e[cleanId + "_KEY"];
  }

  return (raw || "")
    .split(",")
    .map((apiKey) => apiKey.trim())
    .filter(Boolean)
    .map((apiKey) => ({ apiKey }));
}

// Very short TTL cache: credentials are read multiple times per request (each
// cascade attempt) and each read costs a KV get + JSON parse + sort.
// Scoped per `env` (WeakMap) so distinct bindings never share entries — this
// matters for tests and any multi-env isolate.
//
// Also kept below the model-disabled cooldown (`markKeyModelUnavailable`): a
// cached, still-enabled key would otherwise be re-selected for the same model
// as soon as the short TTL lapsed, while its KV block is still active.
const CRED_CACHE_TTL_MS = 1_000;
const credCaches = new WeakMap<object, Map<string, { data: ProviderCredential[]; ts: number }>>();
// Track caches so provider-scoped invalidation can reach all of them.
const knownCredCaches = new Set<Map<string, { data: ProviderCredential[]; ts: number }>>();

function credCacheFor(env: EnvBindings): Map<string, { data: ProviderCredential[]; ts: number }> {
  let m = credCaches.get(env as unknown as object);
  if (!m) {
  m = new Map();
  credCaches.set(env as unknown as object, m);
  knownCredCaches.add(m);
  }
  return m;
}

export function invalidateCredentialCache(providerId?: string): void {
  // Provider-scoped invalidation is applied to every known env cache.
  if (providerId) {
  const id = normalizeProviderId(providerId);
  for (const m of knownCredCaches) m.delete(id);
  return;
  }
  for (const m of knownCredCaches) m.clear();
  for (const m of knownHealthyCooldownMaps) m.clear();
  keyUsageCounts.clear();
}

// Drop cached credentials the moment keys are written in this isolate, and
// clear the cooldowns of every key marked by any store we saw: a credential
// that was just fixed or re-enabled must be usable immediately, not after the
// old block lapses (the admin write does not say which keys changed).
onCredentialsChanged((providerId) => {
  invalidateCredentialCache(providerId);
  // The listener is sync; the deletions run in the background but stay
  // awaitable (tests, `__resetKeyPoolStateForTests`).
  const envs = Array.from(knownCooldownEnvs);
  const previous = cooldownClears;
  cooldownClears = Promise.all([
    previous.catch(() => {}),
    ...envs.map((env) => clearKeyCooldowns(env, providerId).catch(() => {})),
  ]).then(() => {});
});
let cooldownClears: Promise<void> = Promise.resolve();

/**
 * Drops cooldowns / model blocks for **one provider** (or every provider when
 * `providerId` is omitted) — in memory and in KV (`cooldown:<digest>`,
 * `cooldown_model:<digest>:<model>`). Called when that provider's credentials
 * change, so a fixed or re-enabled key is usable immediately while other
 * providers keep their cooldowns (a credential change on provider A must not
 * un-cool provider B's rate-limited keys).
 */
export async function clearKeyCooldowns(env?: EnvBindings, providerId?: string): Promise<void> {
  // An unknown owner ("") is cleared too: on any credential change we cannot
  // tell which provider it belonged to, so it must not survive as a stale block.
  const wanted = providerId ? normalizeProviderId(providerId) : null;
  const removeIf = (map: Map<string, string>): string[] => {
    const ids: string[] = [];
    for (const [id, owner] of map) {
      if (wanted && owner !== wanted && owner !== "") continue;
      ids.push(id);
      map.delete(id);
    }
    return ids;
  };
  const apiKeys = removeIf(markedKeys);
  const modelIds = removeIf(markedModelIds);
  // In-memory entries are keyed by the digest id too; drop their expiry now.
  for (const id of modelIds) keyModelBlocks.delete(id);
  if (!wanted) {
    keyCooldowns.clear();
    keyModelBlocks.clear();
  } else {
    for (const apiKey of apiKeys) {
      keyCooldowns.delete(await keyDigest(apiKey));
    }
  }
  const kv = env?.OMNI_CACHE;
  if (!kv) return;
  const keys: string[] = [];
  for (const apiKey of apiKeys) keys.push(KV_COOLDOWN_PREFIX + (await keyDigest(apiKey)));
  for (const id of modelIds) keys.push(KV_MODEL_BLOCK_PREFIX + id);
  // One batched delete per namespace call instead of N round-trips.
  const batch = 100;
  for (let i = 0; i < keys.length; i += batch) {
    await Promise.all(keys.slice(i, i + batch).map((key) => kv.delete(key).catch(() => {})));
  }
}

/**
 * Test helper: the KV cooldown key of an API key (`cooldown:<digest>`) and of
 * one of its model blocks (`cooldown_model:<digest>:<model>`). Exposes only the
 * digest, never the key itself.
 */
export async function __cooldownKeysForTests(
  apiKey: string,
  model?: string,
): Promise<{ cooldownKey: string; modelKey?: string }> {
  const digest = await keyDigest(apiKey);
  return {
    cooldownKey: KV_COOLDOWN_PREFIX + digest,
    ...(model ? { modelKey: KV_MODEL_BLOCK_PREFIX + (await keyModelId(apiKey, model)) } : {}),
  };
}

export async function getProviderCredentials(env: EnvBindings, providerId: string): Promise<ProviderCredential[]> {
  providerId = normalizeProviderId(providerId);
  const credCache = credCacheFor(env);
  const cached = credCache.get(providerId);
  if (cached && Date.now() - cached.ts < CRED_CACHE_TTL_MS) return cached.data;
  const stored = (await getStoredProviderCredentials(env, providerId)).filter((entry) => entry.enabled !== false);
  const envCreds = environmentCredentials(env, providerId).map((entry, idx) => ({
  ...entry,
  priority: entry.priority ?? idx + 1,
  enabled: true,
  }));
  const all = [...stored, ...envCreds];
  const seen = new Set<string>();
  const deduped = all.filter((entry) => {
  const id = entry.apiKey;
  if (seen.has(id)) return false;
  seen.add(id);
  return true;
  });
  const sorted = deduped
  .map((entry, idx) => ({ entry, idx, priority: entry.priority ?? idx + 1 }))
  .sort((a, b) => a.priority - b.priority || a.idx - b.idx)
  .map((item) => item.entry);
  credCache.set(providerId, { data: sorted, ts: Date.now() });
  return sorted;
}

export async function getProviderKeys(env: EnvBindings, providerId: string): Promise<string[]> {
  return (await getProviderCredentials(env, providerId)).map((entry) => entry.apiKey);
}

async function isKeyCooledDown(env: EnvBindings, apiKey: string): Promise<boolean> {
  const now = Date.now();
  // In-memory + KV entries are keyed by the key digest, never the raw key.
  const id = await keyDigest(apiKey);
  const localExpiry = keyCooldowns.get(id);
  if (localExpiry !== undefined) {
    if (now < localExpiry) return true;
    keyCooldowns.delete(id);
  }
  if (env.OMNI_CACHE) {
    const healthy = healthyCacheFor(env.OMNI_CACHE);
    const cacheKey = KV_COOLDOWN_PREFIX + id;
    const cleanUntil = healthy.get(cacheKey);
    if (cleanUntil !== undefined && now < cleanUntil) return false;
    const kvVal = await env.OMNI_CACHE.get(cacheKey);
    if (kvVal) {
      const kvExpiry = parseInt(kvVal, 10);
      if (!isNaN(kvExpiry) && now < kvExpiry) {
        healthy.delete(cacheKey);
        keyCooldowns.set(id, kvExpiry);
        return true;
      }
    }
    healthy.set(cacheKey, now + HEALTHY_KEY_CACHE_MS);
  }
  return false;
}

// Usage counts per apiKey for the "least-used" strategy (per isolate).
const keyUsageCounts = new Map<string, number>();
function noteKeyUsage(apiKey: string): void {
  keyUsageCounts.set(apiKey, (keyUsageCounts.get(apiKey) ?? 0) + 1);
}

/**
 * Orders a flat list of candidate credentials according to the provider's key
 * strategy. "priority" keeps tier order and rotates inside each tier (legacy
 * behaviour); the others balance across every enabled key.
 */
function orderEntriesForStrategy(
  entries: ProviderCredential[],
  providerId: string,
  strategy: KeyStrategy,
  model: string
): ProviderCredential[] {
  if (strategy === "priority") {
  // Tier-major order: sort by priority, round-robin within each tier.
  const tiers = Array.from(new Set(entries.map((e) => e.priority ?? 1))).sort((a, b) => a - b);
  const out: ProviderCredential[] = [];
  for (const tier of tiers) {
  const tierEntries = entries.filter((e) => (e.priority ?? 1) === tier);
  const rotKey = `${providerId}:p${tier}:${model}`;
  const start = keyRotationIndex[rotKey] || 0;
  for (let i = 0; i < tierEntries.length; i++) out.push(tierEntries[(start + i) % tierEntries.length]);
  keyRotationIndex[rotKey] = (start + 1) % Math.max(1, tierEntries.length);
  }
  return out;
  }

  if (strategy === "random") {
  const shuffled = [...entries];
  for (let i = shuffled.length - 1; i > 0; i--) {
  const j = Math.floor(Math.random() * (i + 1));
  [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled;
  }

  if (strategy === "least-used") {
  return [...entries].sort((a, b) => (keyUsageCounts.get(a.apiKey) ?? 0) - (keyUsageCounts.get(b.apiKey) ?? 0));
  }

  // round-robin across all enabled keys (ignores priority tiers)
  const rotKey = `${providerId}:rr:${model}`;
  const start = keyRotationIndex[rotKey] || 0;
  const rotated: ProviderCredential[] = [];
  for (let i = 0; i < entries.length; i++) rotated.push(entries[(start + i) % entries.length]);
  keyRotationIndex[rotKey] = (start + 1) % Math.max(1, entries.length);
  return rotated;
}

export async function selectActiveCredential(
  env: EnvBindings,
  providerId: string,
  strategy: KeyStrategy = "priority"
): Promise<ProviderCredential> {
  providerId = normalizeProviderId(providerId);
  const entries = await getProviderCredentials(env, providerId);
  if (entries.length === 0) return { apiKey: "" };

  const ordered = orderEntriesForStrategy(entries, providerId, strategy, "");
  for (const entry of ordered) {
  if (!(await isKeyCooledDown(env, entry.apiKey))) {
  noteKeyUsage(entry.apiKey);
  return entry;
  }
  }
  console.warn("[EdgeRouter KeyPool] All keys for provider " + providerId + " are in cooldown. Falling back to first.");
  return entries[0];
}

export async function selectActiveKey(env: EnvBindings, providerId: string): Promise<string> {
  return (await selectActiveCredential(env, providerId)).apiKey;
}

export async function markKeyRateLimited(
  env: EnvBindings,
  apiKey: string,
  cooldownSec = 60,
  providerId?: string,
): Promise<void> {
  const expiryMs = Date.now() + cooldownSec * 1000;
  const id = await keyDigest(apiKey);
  keyCooldowns.set(id, expiryMs);
  markedKeys.set(apiKey, providerId ? normalizeProviderId(providerId) : "");
  knownCooldownEnvs.add(env);
  if (env.OMNI_CACHE) {
    healthyCacheFor(env.OMNI_CACHE).delete(KV_COOLDOWN_PREFIX + id);
    await env.OMNI_CACHE.put(KV_COOLDOWN_PREFIX + id, String(expiryMs), { expirationTtl: cooldownSec + 10 });
  }
}

const KV_MODEL_BLOCK_PREFIX = "cooldown_model:";
const keyModelBlocks: Map<string, number> = new Map();
/**
 * A model unavailable on one key is retried at most this long after it fails
 * (was up to 3600 s): quotas reset sooner, and a false block must not hide a
 * working model for an hour.
 */
const MODEL_BLOCK_MAX_SEC = 15 * 60;

// apiKey -> 12-byte hex prefix. API keys never change, so the SHA-256 digest
// is computed once per key instead of on every attempt/block check.
const keyDigestCache = new Map<string, string>();
const HEX_BYTE = Array.from({ length: 256 }, (_, b) => b.toString(16).padStart(2, "0"));

async function keyDigest(apiKey: string): Promise<string> {
  const cached = keyDigestCache.get(apiKey);
  if (cached !== undefined) return cached;
  const data = textEncoder.encode(apiKey);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  let hex = "";
  for (let i = 0; i < 12; i++) hex += HEX_BYTE[digest[i]];
  keyDigestCache.set(apiKey, hex);
  return hex;
}

async function keyModelId(apiKey: string, model: string): Promise<string> {
  return (await keyDigest(apiKey)) + ":" + model;
}

export async function markKeyModelUnavailable(
  env: EnvBindings,
  apiKey: string,
  model: string,
  cooldownSec: number,
  providerId?: string,
): Promise<void> {
  const sec = Math.max(1, Math.min(cooldownSec, MODEL_BLOCK_MAX_SEC));
  const id = await keyModelId(apiKey, model);
  const expiryMs = Date.now() + sec * 1000;
  keyModelBlocks.set(id, expiryMs);
  markedKeys.set(apiKey, providerId ? normalizeProviderId(providerId) : "");
  markedModelIds.set(id, providerId ? normalizeProviderId(providerId) : "");
  knownCooldownEnvs.add(env);
  if (env.OMNI_CACHE) {
    healthyCacheFor(env.OMNI_CACHE).delete(KV_MODEL_BLOCK_PREFIX + id);
    await env.OMNI_CACHE.put(KV_MODEL_BLOCK_PREFIX + id, String(expiryMs), {
      expirationTtl: Math.min(sec + 10, MODEL_BLOCK_MAX_SEC + 10),
    });
  }
}

async function isKeyModelBlocked(env: EnvBindings, apiKey: string, model: string): Promise<boolean> {
  const id = await keyModelId(apiKey, model);
  const now = Date.now();
  const local = keyModelBlocks.get(id);
  if (local !== undefined) {
    if (now < local) return true;
    keyModelBlocks.delete(id);
  }
  if (env.OMNI_CACHE) {
    const healthy = healthyCacheFor(env.OMNI_CACHE);
    const cacheKey = KV_MODEL_BLOCK_PREFIX + id;
    const cleanUntil = healthy.get(cacheKey);
    if (cleanUntil !== undefined && now < cleanUntil) return false;
    const kvVal = await env.OMNI_CACHE.get(cacheKey);
    const expiry = kvVal ? parseInt(kvVal, 10) : NaN;
    if (!isNaN(expiry) && now < expiry) {
      healthy.delete(cacheKey);
      keyModelBlocks.set(id, expiry);
      return true;
    }
    healthy.set(cacheKey, now + HEALTHY_KEY_CACHE_MS);
  }
  return false;
}

/**
 * Selects a credential for a single cascade attempt.
 * Skips keys already tried in this request, in cooldown, or blocked for the model.
 * Returns null when no usable key remains so the cascade advances to the next candidate.
 */
export async function selectCredentialForAttempt(
  env: EnvBindings,
  providerId: string,
  model: string,
  tried: Set<string>,
  strategy: KeyStrategy = "priority"
): Promise<ProviderCredential | null> {
  providerId = normalizeProviderId(providerId);
  const entries = await getProviderCredentials(env, providerId);
  if (entries.length === 0) return tried.has("") ? null : { apiKey: "" };

  const ordered = orderEntriesForStrategy(entries, providerId, strategy, model);
  for (const entry of ordered) {
  if (tried.has(entry.apiKey)) continue;
  if (await isKeyCooledDown(env, entry.apiKey)) continue;
  if (await isKeyModelBlocked(env, entry.apiKey, model)) continue;
  noteKeyUsage(entry.apiKey);
  return entry;
  }
  return null;
}

/** Test helper: clears in-memory key pool state. */
export async function __resetKeyPoolStateForTests(): Promise<void> {
  await cooldownClears.catch(() => {});
  for (const k of Object.keys(keyRotationIndex)) delete keyRotationIndex[k];
  keyCooldowns.clear();
  keyModelBlocks.clear();
  keyDigestCache.clear();
  for (const m of knownCredCaches) m.clear();
  for (const m of knownHealthyCooldownMaps) m.clear();
  keyUsageCounts.clear();
  markedKeys.clear();
  markedModelIds.clear();
  knownCooldownEnvs.clear();
  cooldownClears = Promise.resolve();
}
