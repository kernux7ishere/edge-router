// Credential pool selection, rotation strategies, and SHA-256 keyed cooldown management.

import type { EnvBindings } from "@/types/provider";
import { getStoredProviderCredentials, onCredentialsChanged } from "@/admin/store";
import type { ProviderCredential, KeyStrategy } from "@/admin/store";
import { normalizeProviderId } from "@/config/providerAliases";

const COOLDOWN_KV_PREFIX = "cooldown:";
const MODEL_BLOCK_KV_PREFIX = "cooldown_model:";
const HEALTHY_NEGATIVE_TTL_MS = 5_000;
const CRED_CACHE_TTL_MS = 1_000;
const MAX_MODEL_BLOCK_SEC = 15 * 60;
const MAX_DIGEST_CACHE = 1024;
const KV_DELETE_BATCH = 100;

const ENCODER = new TextEncoder();
const HEX_TABLE: readonly string[] = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, "0"),
);

const rotationCursors = new Map<string, number>();
const keyCooldowns = new Map<string, number>();
const modelCooldowns = new Map<string, number>();
const usageTallies = new Map<string, number>();
const digestMemo = new Map<string, string>();

// Ownership indices used to scope cooldown flushes when a provider's keys are updated.
const trackedKeys = new Map<string, string>(); // raw apiKey -> normalized providerId ("" = unknown)
const trackedModelBlocks = new Map<string, string>(); // "<digest>:<model>" -> normalized providerId
const observedEnvs = new Set<EnvBindings>();

const healthyCacheByKv = new WeakMap<object, Map<string, number>>();
const allHealthyCaches = new Set<Map<string, number>>();
const credCacheByEnv = new WeakMap<object, Map<string, { list: ProviderCredential[]; at: number }>>();
const allCredCaches = new Set<Map<string, { list: ProviderCredential[]; at: number }>>();

let pendingCooldownFlush: Promise<void> = Promise.resolve();

function healthyCacheFor(kv: KVNamespace): Map<string, number> {
  const ref = kv as unknown as object;
  let map = healthyCacheByKv.get(ref);
  if (!map) {
    map = new Map();
    healthyCacheByKv.set(ref, map);
    allHealthyCaches.add(map);
  }
  return map;
}

function credCacheFor(env: EnvBindings): Map<string, { list: ProviderCredential[]; at: number }> {
  const ref = env as unknown as object;
  let map = credCacheByEnv.get(ref);
  if (!map) {
    map = new Map();
    credCacheByEnv.set(ref, map);
    allCredCaches.add(map);
  }
  return map;
}

const ENV_KEY_ALIASES: Record<string, readonly string[]> = {
  alibaba: ["ALIBABA_API_KEYS", "ALIBABA_API_KEY", "DASHSCOPE_API_KEY"],
  gemini: ["GEMINI_API_KEYS", "GEMINI_API_KEY"],
  groq: ["GROQ_API_KEYS", "GROQ_API_KEY"],
  cerebras: ["CEREBRAS_API_KEYS", "CEREBRAS_API_KEY"],
  sambanova: ["SAMBANOVA_API_KEYS", "SAMBANOVA_API_KEY"],
  mistral: ["MISTRAL_API_KEYS", "MISTRAL_API_KEY"],
  openrouter: ["OPENROUTER_API_KEYS", "OPENROUTER_API_KEY"],
  deepseek: ["DEEPSEEK_API_KEYS", "DEEPSEEK_API_KEY"],
  pollinations: ["POLLINATIONS_API_KEYS", "POLLINATIONS_API_KEY"],
  tavily: ["TAVILY_API_KEYS", "TAVILY_API_KEY"],
  serper: ["SERPER_API_KEYS", "SERPER_API_KEY"],
  firecrawl: ["FIRECRAWL_API_KEYS", "FIRECRAWL_API_KEY"],
  exa: ["EXA_API_KEY"],
  "jina-reader": ["JINA_API_KEY", "JINA_READER_API_KEY"],
  nvidia: ["NVIDIA_API_KEYS", "NVIDIA_API_KEY"],
};

function readEnvFallbackKeys(env: EnvBindings, providerId: string): ProviderCredential[] {
  const canonical = normalizeProviderId(providerId);
  const bag = env as Record<string, unknown>;
  const candidates = ENV_KEY_ALIASES[canonical] ?? ENV_KEY_ALIASES[providerId];

  let raw = "";
  if (candidates) {
    for (let i = 0; i < candidates.length; i++) {
      const val = bag[candidates[i]];
      if (typeof val === "string" && val.length > 0) {
        raw = val;
        break;
      }
    }
  }
  if (!raw) {
    const stem = canonical.toUpperCase().replace(/[^A-Z0-9]/g, "_");
    const dynamic = bag[`${stem}_API_KEYS`] ?? bag[`${stem}_API_KEY`] ?? bag[`${stem}_KEY`];
    if (typeof dynamic === "string") raw = dynamic;
  }
  if (!raw) return [];

  const result: ProviderCredential[] = [];
  for (const part of raw.split(",")) {
    const apiKey = part.trim();
    if (apiKey) result.push({ apiKey });
  }
  return result;
}

async function digestApiKey(apiKey: string): Promise<string> {
  const hit = digestMemo.get(apiKey);
  if (hit !== undefined) return hit;

  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", ENCODER.encode(apiKey)));
  let hex = "";
  for (let i = 0; i < 12; i++) hex += HEX_TABLE[bytes[i]];

  if (digestMemo.size >= MAX_DIGEST_CACHE) digestMemo.clear();
  digestMemo.set(apiKey, hex);
  return hex;
}

async function formatKeyModelId(apiKey: string, model: string): Promise<string> {
  return `${await digestApiKey(apiKey)}:${model}`;
}

export function invalidateCredentialCache(providerId?: string): void {
  if (providerId) {
    const canonical = normalizeProviderId(providerId);
    for (const map of allCredCaches) map.delete(canonical);
    return;
  }
  for (const map of allCredCaches) map.clear();
  for (const map of allHealthyCaches) map.clear();
  usageTallies.clear();
}

onCredentialsChanged((providerId) => {
  invalidateCredentialCache(providerId);
  const envs = Array.from(observedEnvs);
  const prev = pendingCooldownFlush;
  pendingCooldownFlush = Promise.all([
    prev.catch(() => {}),
    ...envs.map((env) => clearKeyCooldowns(env, providerId).catch(() => {})),
  ]).then(() => {});
});

export async function clearKeyCooldowns(env?: EnvBindings, providerId?: string): Promise<void> {
  const scope = providerId ? normalizeProviderId(providerId) : null;

  const drainMatching = (index: Map<string, string>): string[] => {
    const removed: string[] = [];
    for (const [id, owner] of index) {
      if (scope && owner !== scope && owner !== "") continue;
      removed.push(id);
      index.delete(id);
    }
    return removed;
  };

  const flushedApiKeys = drainMatching(trackedKeys);
  const flushedModelIds = drainMatching(trackedModelBlocks);

  for (const id of flushedModelIds) modelCooldowns.delete(id);

  const flushedDigests: string[] = [];
  if (!scope) {
    keyCooldowns.clear();
    modelCooldowns.clear();
    for (const apiKey of flushedApiKeys) flushedDigests.push(await digestApiKey(apiKey));
  } else {
    for (const apiKey of flushedApiKeys) {
      const digest = await digestApiKey(apiKey);
      flushedDigests.push(digest);
      keyCooldowns.delete(digest);
    }
  }

  const kv = env?.OMNI_CACHE;
  if (!kv) return;

  const kvKeys: string[] = [
    ...flushedDigests.map((d) => COOLDOWN_KV_PREFIX + d),
    ...flushedModelIds.map((id) => MODEL_BLOCK_KV_PREFIX + id),
  ];

  for (let i = 0; i < kvKeys.length; i += KV_DELETE_BATCH) {
    const slice = kvKeys.slice(i, i + KV_DELETE_BATCH);
    await Promise.all(slice.map((k) => kv.delete(k).catch(() => {})));
  }
}

export async function __cooldownKeysForTests(
  apiKey: string,
  model?: string,
): Promise<{ cooldownKey: string; modelKey?: string }> {
  const digest = await digestApiKey(apiKey);
  return {
    cooldownKey: COOLDOWN_KV_PREFIX + digest,
    ...(model ? { modelKey: MODEL_BLOCK_KV_PREFIX + (await formatKeyModelId(apiKey, model)) } : {}),
  };
}

export async function getProviderCredentials(
  env: EnvBindings,
  providerId: string,
): Promise<ProviderCredential[]> {
  const canonical = normalizeProviderId(providerId);
  const cache = credCacheFor(env);
  const now = Date.now();
  const cached = cache.get(canonical);
  if (cached && now - cached.at < CRED_CACHE_TTL_MS) return cached.list;

  const stored = await getStoredProviderCredentials(env, canonical);
  const envCreds = readEnvFallbackKeys(env, canonical);

  const seen = new Set<string>();
  const combined: Array<{ cred: ProviderCredential; order: number; priority: number }> = [];

  for (let i = 0; i < stored.length; i++) {
    const entry = stored[i];
    if (entry.enabled === false || seen.has(entry.apiKey)) continue;
    seen.add(entry.apiKey);
    combined.push({ cred: entry, order: combined.length, priority: entry.priority ?? combined.length + 1 });
  }

  for (let i = 0; i < envCreds.length; i++) {
    const entry = envCreds[i];
    if (seen.has(entry.apiKey)) continue;
    seen.add(entry.apiKey);
    const cred: ProviderCredential = { ...entry, priority: entry.priority ?? i + 1, enabled: true };
    combined.push({ cred, order: combined.length, priority: cred.priority! });
  }

  combined.sort((a, b) => a.priority - b.priority || a.order - b.order);
  const sorted = combined.map((item) => item.cred);

  cache.set(canonical, { list: sorted, at: Date.now() });
  return sorted;
}

export async function getProviderKeys(env: EnvBindings, providerId: string): Promise<string[]> {
  return (await getProviderCredentials(env, providerId)).map((entry) => entry.apiKey);
}

async function isBlockedInPool(
  env: EnvBindings,
  localMap: Map<string, number>,
  kvPrefix: string,
  id: string,
): Promise<boolean> {
  const now = Date.now();
  const localUntil = localMap.get(id);
  if (localUntil !== undefined) {
    if (now < localUntil) return true;
    localMap.delete(id);
  }

  const kv = env.OMNI_CACHE;
  if (!kv) return false;

  const healthy = healthyCacheFor(kv);
  const kvKey = kvPrefix + id;
  const cleanUntil = healthy.get(kvKey);
  if (cleanUntil !== undefined && now < cleanUntil) return false;

  const raw = await kv.get(kvKey);
  if (raw) {
    const expiry = Number.parseInt(raw, 10);
    if (Number.isFinite(expiry) && now < expiry) {
      healthy.delete(kvKey);
      localMap.set(id, expiry);
      return true;
    }
  }

  healthy.set(kvKey, now + HEALTHY_NEGATIVE_TTL_MS);
  return false;
}

function bumpUsage(apiKey: string): void {
  usageTallies.set(apiKey, (usageTallies.get(apiKey) ?? 0) + 1);
}

function rotateSlice<T>(items: readonly T[], rotKey: string, out: T[]): void {
  const len = items.length;
  if (len === 0) return;
  const start = (rotationCursors.get(rotKey) ?? 0) % len;
  for (let i = 0; i < len; i++) out.push(items[(start + i) % len]);
  rotationCursors.set(rotKey, (start + 1) % len);
}

/** Orders already priority-sorted credentials according to the configured key strategy. */
function orderCredentials(
  entries: ProviderCredential[],
  providerId: string,
  strategy: KeyStrategy,
  model: string,
): ProviderCredential[] {
  if (entries.length <= 1) return entries;

  if (strategy === "priority") {
    // Entries are pre-sorted by priority; group contiguous tiers in one linear pass.
    const out: ProviderCredential[] = [];
    let start = 0;
    while (start < entries.length) {
      const tier = entries[start].priority ?? 1;
      let end = start + 1;
      while (end < entries.length && (entries[end].priority ?? 1) === tier) end++;
      rotateSlice(entries.slice(start, end), `${providerId}:p${tier}:${model}`, out);
      start = end;
    }
    return out;
  }

  if (strategy === "random") {
    const copy = entries.slice();
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = copy[i];
      copy[i] = copy[j];
      copy[j] = tmp;
    }
    return copy;
  }

  if (strategy === "least-used") {
    return entries
      .slice()
      .sort((a, b) => (usageTallies.get(a.apiKey) ?? 0) - (usageTallies.get(b.apiKey) ?? 0));
  }

  // Default: round-robin across all enabled keys regardless of priority tier
  const out: ProviderCredential[] = [];
  rotateSlice(entries, `${providerId}:rr:${model}`, out);
  return out;
}

export async function selectActiveCredential(
  env: EnvBindings,
  providerId: string,
  strategy: KeyStrategy = "priority",
): Promise<ProviderCredential> {
  const canonical = normalizeProviderId(providerId);
  const entries = await getProviderCredentials(env, canonical);
  if (entries.length === 0) return { apiKey: "" };

  const ordered = orderCredentials(entries, canonical, strategy, "");
  for (let i = 0; i < ordered.length; i++) {
    const entry = ordered[i];
    const digest = await digestApiKey(entry.apiKey);
    if (!(await isBlockedInPool(env, keyCooldowns, COOLDOWN_KV_PREFIX, digest))) {
      bumpUsage(entry.apiKey);
      return entry;
    }
  }

  console.warn(`[EdgeRouter KeyPool] All keys for ${canonical} are cooled down; falling back to first.`);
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
  const digest = await digestApiKey(apiKey);
  keyCooldowns.set(digest, expiryMs);
  trackedKeys.set(apiKey, providerId ? normalizeProviderId(providerId) : "");
  observedEnvs.add(env);

  if (env.OMNI_CACHE) {
    const kvKey = COOLDOWN_KV_PREFIX + digest;
    healthyCacheFor(env.OMNI_CACHE).delete(kvKey);
    await env.OMNI_CACHE.put(kvKey, String(expiryMs), { expirationTtl: cooldownSec + 10 });
  }
}

export async function markKeyModelUnavailable(
  env: EnvBindings,
  apiKey: string,
  model: string,
  cooldownSec: number,
  providerId?: string,
): Promise<void> {
  const boundedSec = Math.max(1, Math.min(cooldownSec, MAX_MODEL_BLOCK_SEC));
  const id = await formatKeyModelId(apiKey, model);
  const expiryMs = Date.now() + boundedSec * 1000;
  const owner = providerId ? normalizeProviderId(providerId) : "";

  modelCooldowns.set(id, expiryMs);
  trackedKeys.set(apiKey, owner);
  trackedModelBlocks.set(id, owner);
  observedEnvs.add(env);

  if (env.OMNI_CACHE) {
    const kvKey = MODEL_BLOCK_KV_PREFIX + id;
    healthyCacheFor(env.OMNI_CACHE).delete(kvKey);
    await env.OMNI_CACHE.put(kvKey, String(expiryMs), {
      expirationTtl: Math.min(boundedSec + 10, MAX_MODEL_BLOCK_SEC + 10),
    });
  }
}

export async function selectCredentialForAttempt(
  env: EnvBindings,
  providerId: string,
  model: string,
  tried: Set<string>,
  strategy: KeyStrategy = "priority",
): Promise<ProviderCredential | null> {
  const canonical = normalizeProviderId(providerId);
  const entries = await getProviderCredentials(env, canonical);
  if (entries.length === 0) return tried.has("") ? null : { apiKey: "" };

  const ordered = orderCredentials(entries, canonical, strategy, model);
  for (let i = 0; i < ordered.length; i++) {
    const entry = ordered[i];
    if (tried.has(entry.apiKey)) continue;
    const digest = await digestApiKey(entry.apiKey);
    if (await isBlockedInPool(env, keyCooldowns, COOLDOWN_KV_PREFIX, digest)) continue;
    if (await isBlockedInPool(env, modelCooldowns, MODEL_BLOCK_KV_PREFIX, `${digest}:${model}`)) continue;
    bumpUsage(entry.apiKey);
    return entry;
  }
  return null;
}

export async function __resetKeyPoolStateForTests(): Promise<void> {
  await pendingCooldownFlush.catch(() => {});
  rotationCursors.clear();
  keyCooldowns.clear();
  modelCooldowns.clear();
  digestMemo.clear();
  for (const map of allCredCaches) map.clear();
  for (const map of allHealthyCaches) map.clear();
  usageTallies.clear();
  trackedKeys.clear();
  trackedModelBlocks.clear();
  observedEnvs.clear();
  pendingCooldownFlush = Promise.resolve();
}
