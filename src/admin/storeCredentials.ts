// Provider credential persistence (KV credentials_<id> + legacy keys_<id> dual-write)
// with module-level isolate caching and bulk KV reads.

import type { EnvBindings } from "@/types/provider";
import { normalizeProviderId } from "@/config/providerAliases";
import { getMany, type BulkKvGet } from "@/models/kvBatch";
import type { AdminConfig, ProviderCredential } from "./storeTypes";

const CRED_KEY_PREFIX = "credentials_";
const LEGACY_CSV_PREFIX = "keys_";
const CRED_CACHE_TTL_MS = 2_000;

const isTestEnv = typeof process !== "undefined" && Boolean(process.env?.VITEST);
let lastCredKvRef: object | null = null;
const isolateCredCache = new Map<string, { list: ProviderCredential[]; at: number }>();
export const inMemoryCredentials: Record<string, ProviderCredential[]> = {};
const fallbackMemoryCreds = inMemoryCredentials;
const changeListeners: Array<(providerId: string) => void> = [];

function syncCredCacheBinding(kv: object): void {
  if (isTestEnv && lastCredKvRef !== kv) {
    isolateCredCache.clear();
    lastCredKvRef = kv;
  }
}

export function clearCredentialCaches(): void {
  isolateCredCache.clear();
}

export function onCredentialsChanged(listener: (providerId: string) => void): void {
  changeListeners.push(listener);
}

export function notifyCredentialsChanged(providerId: string): void {
  const norm = normalizeProviderId(providerId);
  isolateCredCache.delete(norm);
  for (const fn of changeListeners) {
    try {
      fn(norm);
    } catch {
      // Listener errors must never block credential writes
    }
  }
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

function sanitizeCredential(
  raw: Partial<ProviderCredential>,
  fallbackIndex?: number,
): ProviderCredential | null {
  const token = typeof raw?.apiKey === "string" ? raw.apiKey.trim() : "";
  if (!token) return null;

  const prio =
    typeof raw.priority === "number" && Number.isFinite(raw.priority)
      ? Math.max(1, Math.floor(raw.priority))
      : fallbackIndex !== undefined
        ? fallbackIndex + 1
        : undefined;

  return {
    ...(raw.id ? { id: String(raw.id).trim() } : {}),
    apiKey: token,
    ...(typeof raw.name === "string" && raw.name.trim() ? { name: raw.name.trim() } : {}),
    ...(prio !== undefined ? { priority: prio } : {}),
    enabled: raw.enabled !== false,
    ...(typeof raw.createdAt === "string" && raw.createdAt ? { createdAt: raw.createdAt } : {}),
    ...(typeof raw.disabledReason === "string" && raw.disabledReason
      ? { disabledReason: raw.disabledReason }
      : {}),
    ...(typeof raw.disabledAt === "string" && raw.disabledAt ? { disabledAt: raw.disabledAt } : {}),
    ...(typeof raw.proxyPoolId === "string" && raw.proxyPoolId.trim()
      ? { proxyPoolId: raw.proxyPoolId.trim() }
      : {}),
  };
}

function parseJsonCredentials(raw: string | null | undefined): ProviderCredential[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return parsed
      .map((item, idx) => sanitizeCredential(item as Partial<ProviderCredential>, idx))
      .filter((item): item is ProviderCredential => item !== null);
  } catch {
    return null;
  }
}

function parseCsvCredentials(raw: string | null | undefined): ProviderCredential[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((k) => k.trim())
    .filter(Boolean)
    .map((apiKey, idx) => ({ apiKey, priority: idx + 1, enabled: true }));
}

function rankCredentials(
  entries: ProviderCredential[],
  preferred: Set<string> = new Set(),
): ProviderCredential[] {
  return entries
    .map((item, idx) => ({
      item,
      idx,
      prio:
        typeof item.priority === "number" && Number.isFinite(item.priority)
          ? Math.max(1, Math.floor(item.priority))
          : idx + 1,
      boost: Boolean((item.id && preferred.has(item.id)) || preferred.has(item.apiKey)),
    }))
    .sort((a, b) => {
      if (a.prio !== b.prio) return a.prio - b.prio;
      if (a.boost !== b.boost) return a.boost ? -1 : 1;
      return a.idx - b.idx;
    })
    .map((entry, idx) => ({ ...entry.item, priority: idx + 1 }));
}

export async function getStoredProviderCredentials(
  env: EnvBindings,
  providerId: string,
): Promise<ProviderCredential[]> {
  const id = normalizeProviderId(providerId);
  const kv = env.OMNI_KEYS;
  if (!kv) return (fallbackMemoryCreds[id] ?? []).map((c) => ({ ...c }));

  syncCredCacheBinding(kv);
  const now = Date.now();
  const cached = isolateCredCache.get(id);
  if (cached && now - cached.at < CRED_CACHE_TTL_MS) return cached.list;

  const jsonParsed = parseJsonCredentials(await kv.get(CRED_KEY_PREFIX + id));
  if (jsonParsed) {
    isolateCredCache.set(id, { list: jsonParsed, at: Date.now() });
    return jsonParsed;
  }

  const csvParsed = parseCsvCredentials(await kv.get(LEGACY_CSV_PREFIX + id));
  isolateCredCache.set(id, { list: csvParsed, at: Date.now() });
  return csvParsed;
}

export async function batchGetStoredProviderCredentials(
  env: EnvBindings,
  providerIds: string[],
): Promise<Map<string, ProviderCredential[]>> {
  const out = new Map<string, ProviderCredential[]>();
  const uniqueIds = Array.from(new Set(providerIds.map((p) => normalizeProviderId(p)).filter(Boolean)));
  if (uniqueIds.length === 0) return out;

  const kv = env.OMNI_KEYS;
  if (!kv) {
    for (const id of uniqueIds) {
      out.set(id, (fallbackMemoryCreds[id] ?? []).map((c) => ({ ...c })));
    }
    return out;
  }

  syncCredCacheBinding(kv);
  const now = Date.now();
  const missing: string[] = [];
  for (const id of uniqueIds) {
    const hit = isolateCredCache.get(id);
    if (hit && now - hit.at < CRED_CACHE_TTL_MS) {
      out.set(id, hit.list);
    } else {
      missing.push(id);
    }
  }
  if (missing.length === 0) return out;

  const bulkKv = kv as unknown as BulkKvGet;
  try {
    const primary = await getMany(
      bulkKv,
      missing.map((id) => CRED_KEY_PREFIX + id),
    );
    if (primary.size === 0) return out;

    const fetchedAt = Date.now();
    const needLegacy: string[] = [];
    for (const id of missing) {
      const parsed = parseJsonCredentials(primary.get(CRED_KEY_PREFIX + id));
      if (parsed) {
        isolateCredCache.set(id, { list: parsed, at: fetchedAt });
        out.set(id, parsed);
      } else {
        needLegacy.push(id);
      }
    }

    if (needLegacy.length > 0) {
      const legacy = await getMany(
        bulkKv,
        needLegacy.map((id) => LEGACY_CSV_PREFIX + id),
      );
      if (legacy.size > 0) {
        const legacyAt = Date.now();
        for (const id of needLegacy) {
          const creds = parseCsvCredentials(legacy.get(LEGACY_CSV_PREFIX + id));
          isolateCredCache.set(id, { list: creds, at: legacyAt });
          out.set(id, creds);
        }
      }
    }
  } catch {
    // Fall back safely to individual reads on bulk KV error
  }

  return out;
}

export interface CredentialStoreHooks {
  isCustomProvider: (providerId: string) => boolean;
  syncCustomProviderKeys: (env: EnvBindings, providerId: string, keys: string[]) => Promise<void>;
  invalidateConfigCache: () => void;
}

export function createCredentialMutators(hooks: CredentialStoreHooks) {
  async function setStoredProviderCredentials(
    env: EnvBindings,
    providerId: string,
    credentials: ProviderCredential[],
    preferredIds: Set<string> = new Set(),
  ): Promise<void> {
    const id = normalizeProviderId(providerId);
    notifyCredentialsChanged(id);

    const sanitized = credentials
      .map((item, idx): ProviderCredential | null => {
        const clean = sanitizeCredential(item, idx);
        if (!clean) return null;
        return {
          ...clean,
          id: clean.id || crypto.randomUUID().replace(/-/g, "").slice(0, 12),
          createdAt: clean.createdAt || new Date().toISOString(),
        };
      })
      .filter((item): item is ProviderCredential => item !== null);

    const deduped = Array.from(new Map(sanitized.map((c) => [c.apiKey, c])).values());
    const ranked = rankCredentials(deduped, preferredIds);
    fallbackMemoryCreds[id] = ranked;

    const kv = env.OMNI_KEYS;
    if (kv) {
      if (ranked.length === 0) {
        await Promise.all([kv.delete(CRED_KEY_PREFIX + id), kv.delete(LEGACY_CSV_PREFIX + id)]);
      } else {
        await Promise.all([
          kv.put(CRED_KEY_PREFIX + id, JSON.stringify(ranked)),
          kv.put(LEGACY_CSV_PREFIX + id, ranked.map((c) => c.apiKey).join(",")),
        ]);
      }
    }

    if (hooks.isCustomProvider(id)) {
      await hooks.syncCustomProviderKeys(
        env,
        id,
        ranked.map((c) => c.apiKey),
      );
    } else {
      hooks.invalidateConfigCache();
    }
  }

  async function appendProviderCredentials(
    env: EnvBindings,
    providerId: string,
    incoming: ProviderCredential[],
  ): Promise<ProviderCredential[]> {
    const id = normalizeProviderId(providerId);
    const localBatch: ProviderCredential[] = [];
    const redirected: Record<string, ProviderCredential[]> = {};

    for (const raw of incoming) {
      let token = (raw.apiKey || "").trim();
      if (!token) continue;
      if (/^Q\.Ab8/i.test(token)) token = `A${token}`;

      const entry: ProviderCredential = { ...raw, apiKey: token, enabled: raw.enabled !== false };
      if (id === "gemini" && token.startsWith("gsk_")) {
        (redirected.groq ||= []).push(entry);
        continue;
      }
      if (id === "groq" && (/^AQ\./i.test(token) || token.startsWith("AIza"))) {
        (redirected.gemini ||= []).push(entry);
        continue;
      }
      localBatch.push(entry);
    }

    for (const [targetId, batch] of Object.entries(redirected)) {
      await appendProviderCredentials(env, targetId, batch);
    }

    const existing = await getStoredProviderCredentials(env, id);
    if (localBatch.length === 0) return existing;

    const byToken = new Map<string, ProviderCredential>();
    let nextPrio = 1;
    for (let i = 0; i < existing.length; i++) {
      const item = existing[i];
      const prio = item.priority ?? i + 1;
      if (prio >= nextPrio) nextPrio = prio + 1;
      byToken.set(item.apiKey, { ...item, priority: prio, enabled: item.enabled !== false });
    }

    const preferred = new Set<string>();
    for (const item of localBatch) {
      const prev = byToken.get(item.apiKey);
      if (prev) {
        if (typeof item.priority === "number") preferred.add(prev.id || prev.apiKey);
        byToken.set(item.apiKey, {
          ...prev,
          ...(item.name ? { name: item.name } : {}),
          ...(typeof item.priority === "number" ? { priority: item.priority } : {}),
          ...(typeof item.enabled === "boolean" ? { enabled: item.enabled } : {}),
          ...(typeof item.proxyPoolId === "string"
            ? { proxyPoolId: item.proxyPoolId.trim() || undefined }
            : {}),
        });
      } else {
        const entryId = item.id || crypto.randomUUID().replace(/-/g, "").slice(0, 12);
        if (typeof item.priority === "number") preferred.add(entryId);
        byToken.set(item.apiKey, {
          ...item,
          id: entryId,
          priority: typeof item.priority === "number" ? item.priority : nextPrio++,
          enabled: item.enabled !== false,
          createdAt: item.createdAt || new Date().toISOString(),
        });
      }
    }

    await setStoredProviderCredentials(env, id, Array.from(byToken.values()), preferred);
    return getStoredProviderCredentials(env, id);
  }

  async function updateProviderCredential(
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
    },
  ): Promise<ProviderCredential[] | null> {
    const id = normalizeProviderId(providerId);
    const existing = await getStoredProviderCredentials(env, id);
    const matchIdx = existing.findIndex(
      (item, idx) =>
        (Boolean(target.id) && (item.id === target.id || `idx_${idx}` === target.id)) ||
        (typeof target.index === "number" && idx === target.index),
    );
    if (matchIdx === -1) return null;

    const current = existing[matchIdx];
    const nextToken = patch.apiKey?.trim() || current.apiKey;
    const preferred = new Set<string>();
    if (typeof patch.priority === "number" && Number.isFinite(patch.priority)) {
      preferred.add(current.id || nextToken);
    }

    const updated = existing.map((item, idx) => {
      if (idx !== matchIdx) return item;
      const disabledMeta =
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
        apiKey: nextToken,
        ...(patch.name !== undefined ? { name: patch.name.trim() || undefined } : {}),
        ...(typeof patch.priority === "number" && Number.isFinite(patch.priority)
          ? { priority: Math.max(1, Math.floor(patch.priority)) }
          : {}),
        ...(typeof patch.enabled === "boolean" ? { enabled: patch.enabled } : {}),
        ...disabledMeta,
        ...(patch.proxyPoolId !== undefined
          ? { proxyPoolId: patch.proxyPoolId.trim() || undefined }
          : {}),
      };
    });

    await setStoredProviderCredentials(env, id, updated, preferred);
    return getStoredProviderCredentials(env, id);
  }

  async function reorderProviderCredentials(
    env: EnvBindings,
    providerId: string,
    updates: Array<{ id?: string; index?: number; priority: number }>,
  ): Promise<ProviderCredential[]> {
    const id = normalizeProviderId(providerId);
    const existing = await getStoredProviderCredentials(env, id);
    const next = existing
      .map((item, idx) => {
        const found = updates.find(
          (u) =>
            (Boolean(u.id) && (item.id === u.id || `idx_${idx}` === u.id)) ||
            (typeof u.index === "number" && u.index === idx),
        );
        return found ? { ...item, priority: Math.max(1, Math.floor(found.priority)) } : item;
      })
      .sort((a, b) => (a.priority ?? 999) - (b.priority ?? 999));

    await setStoredProviderCredentials(env, id, next);
    return getStoredProviderCredentials(env, id);
  }

  return {
    setStoredProviderCredentials,
    appendProviderCredentials,
    updateProviderCredential,
    reorderProviderCredentials,
    getCustomProviderKeys: async (env: EnvBindings, providerId: string): Promise<string[]> =>
      (await getStoredProviderCredentials(env, providerId)).map((c) => c.apiKey),
    setCustomProviderKeys: async (env: EnvBindings, providerId: string, keys: string[]): Promise<void> => {
      await setStoredProviderCredentials(
        env,
        providerId,
        keys.map((apiKey) => ({ apiKey })),
      );
    },
    appendProviderKeys: async (env: EnvBindings, providerId: string, keys: string[]): Promise<string[]> =>
      (
        await appendProviderCredentials(
          env,
          providerId,
          keys.map((apiKey) => ({ apiKey })),
        )
      ).map((c) => c.apiKey),
    removeProviderKeys: async (
      env: EnvBindings,
      providerId: string,
      keysToRemove: string[],
    ): Promise<string[]> => {
      const id = normalizeProviderId(providerId);
      const drop = new Set(keysToRemove.map((k) => k.trim()));
      const kept = (await getStoredProviderCredentials(env, id)).filter((c) => !drop.has(c.apiKey));
      await setStoredProviderCredentials(env, id, kept);
      return kept.map((c) => c.apiKey);
    },
    removeProviderKeyByIndex: async (
      env: EnvBindings,
      providerId: string,
      index: number,
    ): Promise<string[]> => {
      const id = normalizeProviderId(providerId);
      const kept = (await getStoredProviderCredentials(env, id)).filter((_, idx) => idx !== index);
      await setStoredProviderCredentials(env, id, kept);
      return kept.map((c) => c.apiKey);
    },
  };
}
