/**
 * Admin-side glue for the compiled model routes (Phase 3 → Phase 4).
 *
 * Bridges the KV `AdminConfig` to `compileTargets` / `removeTargets`:
 *  - collects the enabled provider/model targets from the config;
 *  - compiles them in batches (sync/reclassify cursors, ≤ 30 models per batch);
 *  - removes targets when a model is removed, or a provider is disabled /
 *    deleted.
 *
 * Every function is best-effort: a KV failure must never fail the admin write
 * that triggered it, so errors are logged and swallowed.
 */

import type { AdminConfig } from "@/admin/store";
import type { EnvBindings } from "@/types/provider";
import type { DictKv } from "@/models/dict";
import {
  LIST_ENDPOINTS,
  LIST_PREFIX,
  ROUTE_PREFIX,
  readSynced,
  markSynced,
  batchTargets,
  compileTargets,
  deriveChatList,
  removeTargets,
  pinnedTargetInput,
  upstreamModelId,
  entryId,
  type CompileResult,
  type ListEndpoint,
  type ModelTargetInput,
} from "@/models/compile";
import { canonicalId } from "@/models/normalize";
import { normalizeStoredList } from "@/models/routeCache";
import { readMetaMapSafe, patchMetaMap } from "@/models/dict";
import { KIND, SRC, fromTuple, toTuple, type MetaTuple } from "@/models/types";
import { PROVIDER_REGISTRY } from "@/config/providers";
import { enrichModelMetadata, getStaticCatalog } from "@/config/modelRegistry";

/**
 * Every model of a provider that is offered to the gateway, regardless of the
 * provider-level enabled flag:
 *   - custom providers: `customProviders[id].models`;
 *   - built-in providers: `registry.models + staticCatalog + customModels[id]`;
 * minus `removedModels[id]` and models disabled via `modelStates`.
 *
 * Single source of truth for `enabledTargets`, `test-models`, `fetch-models` and
 * `GET /models`, so a model the admin sees is exactly a model that can be
 * compiled/tested. Note: `cloudflare-ai` has no `registry.models` (native
 * binding), so without the static catalog its list would be empty.
 */
export function providerModelList(cfg: AdminConfig, providerId: string): string[] {
  const custom = cfg.customProviders?.[providerId];
  if (custom) return routeTargetsFor(cfg, providerId).models;

  const removed = new Set(cfg.removedModels?.[providerId] || []);
  const base = [
    ...(PROVIDER_REGISTRY[providerId]?.models || []),
    ...(getStaticCatalog(providerId) || []),
    ...(cfg.customModels?.[providerId] || []),
  ];
  return Array.from(new Set(base)).filter((modelId) => {
    if (removed.has(modelId)) return false;
    if (cfg.modelStates?.[`${providerId}/${modelId}`]?.enabled === false) return false;
    return true;
  });
}

/** Provider/model pairs currently enabled in the config. */
export function enabledTargets(cfg: AdminConfig, onlyProviderId?: string): ModelTargetInput[] {
  const out: ModelTargetInput[] = [];
  const enabled = (providerId: string) => cfg.providerStates?.[providerId]?.enabled !== false;

  for (const providerId of Object.keys(cfg.customProviders || {})) {
    if (onlyProviderId && providerId !== onlyProviderId) continue;
    if (!enabled(providerId)) continue;
    for (const modelId of providerModelList(cfg, providerId)) out.push({ providerId, modelId });
  }

  // Built-in providers: their registry catalog (or static catalog) plus the
  // admin-added models, minus `removedModels` and disabled models. Without this
  // a compiled `/v1/models` list would hide every built-in model.
  for (const providerId of Object.keys(PROVIDER_REGISTRY)) {
    if (onlyProviderId && providerId !== onlyProviderId) continue;
    if (cfg.customProviders?.[providerId]) continue;
    if (!enabled(providerId)) continue;
    for (const modelId of providerModelList(cfg, providerId)) out.push({ providerId, modelId });
  }
  return dedupe(out);
}

function dedupe(targets: ModelTargetInput[]): ModelTargetInput[] {
  const seen = new Set<string>();
  return targets.filter((target) => {
    const key = `${target.providerId}\u0000${target.modelId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function kvFor(env: EnvBindings): DictKv | undefined {
  return env.OMNI_KEYS as unknown as DictKv | undefined;
}

/**
 * Last compile error seen by `compileProviderModels` / `syncModelsBatch`.
 *
 * Both return `null` for "not configured" AND for "the compile threw"; the
 * admin routes need to tell those apart (P1-S7), and callers run them in the
 * same isolate that reports the failure. Holds the message only (never
 * secrets — it is an exception message).
 */
let lastModelSyncError: string | null = null;

/** Read the last sync error without clearing it (for status endpoints). */
export function peekLastModelSyncError(): string | null {
  return lastModelSyncError;
}

export function takeLastModelSyncError(): string | null {
  const message = lastModelSyncError;
  lastModelSyncError = null;
  return message;
}

export function clearLastModelSyncError(): void {
  lastModelSyncError = null;
}

function recordModelSyncError(err: unknown): void {
  lastModelSyncError = err instanceof Error ? err.message : String(err);
}

/**
 * Compiles a provider's models (Add Model, Sync, provider enable).
 *
 * Returns the compile summary, or null when the write path is not configured
 * (or the compile threw — see `takeLastModelSyncError`).
 */
export async function compileProviderModels(
  env: EnvBindings,
  cfg: AdminConfig,
  providerId: string,
  options: {
    useDict?: boolean;
    forceDict?: boolean;
    reclassify?: boolean;
    /** Per-target overrides for this call (Add Model with an explicit kind). */
    overrideFor?: (modelId: string) => { kind?: number; caps?: number; ctx?: number } | undefined;
  } = {},
): Promise<CompileResult | null> {
  const kv = kvFor(env);
  if (!kv) return null;
  try {
    const baseTargets = enabledTargets(cfg, providerId);
    if (baseTargets.length === 0) return null;
    const targets = options.overrideFor
      ? baseTargets.map((target) => {
          const override = options.overrideFor!(target.modelId);
          return override ? pinnedTargetInput({ ...target, override }) : target;
        })
      : baseTargets;
    return await compileTargets(kv, withDiscoveredCtx(targets), {
      useDict: options.useDict ?? true,
      forceDict: options.forceDict,
      reclassify: options.reclassify,
    });
  } catch (err) {
    console.error("[models] compileProviderModels failed:", err);
    recordModelSyncError(err);
    return null;
  }
}

/**
 * Sync with a cursor: one batch of ≤ 30 models per call. The caller (admin UI)
 * repeats with `nextCursor` until it is null.
 */
export async function syncModelsBatch(
  env: EnvBindings,
  cfg: AdminConfig,
  providerId: string | undefined,
  cursor: number | undefined,
  options: { useDict?: boolean; reclassify?: boolean; forceDict?: boolean } = {},
): Promise<{ processed: number; nextCursor: number | null; names: string[]; synced: boolean } | null> {
  const kv = kvFor(env);
  if (!kv) return null;
  try {
    const targets = enabledTargets(cfg, providerId);
    const { batch, nextCursor } = batchTargets(targets, cursor, 30);
    if (batch.length === 0) return { processed: 0, nextCursor: null, names: [], synced: await readSynced(kv) };
    const useDict = options.useDict ?? false;
    const result = await compileTargets(kv, withDiscoveredCtx(batch), {
      useDict,
      reclassify: options.reclassify === true,
      forceDict: options.forceDict === true,
    });
    if (useDict && options.reclassify !== true) {
      await settleDictCoverage(kv, batch, result.dict, cfg);
    }
    // The last page of a *built-in* sync makes the compiled lists authoritative
    // (`reclassify` never does: it rewrites rows without a full pass).
    if (nextCursor === null && !providerId && !options.reclassify) {
      await markSynced(kv).catch(() => {});
    }
    return { processed: batch.length, nextCursor, names: result.names, synced: await readSynced(kv) };
  } catch (err) {
    console.error("[models] syncModelsBatch failed:", err);
    recordModelSyncError(err);
    return null;
  }
}

/** Adds the provider's known context window to every target (no KV I/O). */
function withDiscoveredCtx(targets: ModelTargetInput[]): ModelTargetInput[] {
  return targets.map((target) => {
    const ctx = enrichModelMetadata(target.providerId, target.modelId).context_length ?? 0;
    return ctx > 0 ? { ...target, catalogCtx: ctx } : target;
  });
}

/**
 * Ends the dictionary retry loop for models it will never contain.
 *
 * A model the dictionary resolved but gave no context window stays
 * `ctx = 0 / src = default`, which `isReclassifiable()` keeps retrying forever.
 * After a *successful* fetch the verdict is final for those ids (`validated`):
 * they get `src = dict` so they stop being refetched; a model absent from the
 * dictionary entirely (`pending`) is final too and keeps 0/0 at `src = default`.
 * The next `forceDict` still re-asks for everything.
 */
async function settleDictCoverage(
  kv: DictKv,
  batch: ModelTargetInput[],
  dict: CompileResult["dict"],
  cfg: AdminConfig,
): Promise<void> {
  if (!dict.validated || !dict.pending) return;
  if (!dict.attempted || dict.status !== "ok") return;
  const validated = new Set(dict.validated);
  const pending = new Set(dict.pending);
  const canonByTarget = new Map<string, string>();
  for (const target of batch) {
    const canon = canonicalId(upstreamModelId(target), []);
    if (!canon) continue;
    canonByTarget.set(`${target.providerId}\u0000${target.modelId}`, canon);
  }
  const meta = await readMetaMapSafe(kv);
  if (!meta) return;
  const patches: Record<string, MetaTuple> = {};
  for (const target of batch) {
    const canon = canonByTarget.get(`${target.providerId}\u0000${target.modelId}`);
    if (!canon) continue;
    if (!validated.has(canon) && !pending.has(canon)) continue;
    const current = meta[canon] ? fromTuple(meta[canon]) : null;
    if (current && current.src !== SRC.DEFAULT) continue;
    // The catalog says a window (known data): keep it, but stop refetching.
    const known = enrichModelMetadata(target.providerId, target.modelId).context_length ?? 0;
    if (known > 0) {
      patches[canon] = toTuple({
        kind: current?.kind ?? KIND.CHAT,
        caps: current?.caps ?? 0,
        ctx: known,
        src: SRC.FAMILY,
      });
    } else if (current && current.ctx > 0) {
      // Only a provider-reported window: default-grade, settled anyway.
      patches[canon] = toTuple({ ...current, src: SRC.DEFAULT });
    }
  }
  if (Object.keys(patches).length > 0) await patchMetaMap(kv, patches).catch(() => {});
}

/** Removes models (or a whole provider) from the compiled routes. */
export async function removeCompiledModels(
  env: EnvBindings,
  targets: ModelTargetInput[],
): Promise<{ groupsTouched: string[]; routesDeleted: string[]; listsWritten: ListEndpoint[] } | null> {
  const kv = kvFor(env);
  if (!kv || targets.length === 0) return null;
  try {
    return await removeTargets(kv, targets);
  } catch (err) {
    console.error("[models] removeCompiledModels failed:", err);
    return null;
  }
}

export interface ProviderRouteTargets {
  models: string[];
  /** Same list plus the models disabled via `modelStates`. */
  allModels: string[];
}

/**
 * Provider → models as they appear in `model:meta`/`model:route:*`.
 *
 * The canonical id is lossy (vendor prefixes/quantization are dropped), so the
 * stored upstream id cannot be rebuilt from it. Reading `model:meta` back would
 * not help either; the routes are enumerated from the config instead, including
 * the disabled ones so they can be removed.
 */
export function routeTargetsFor(cfg: AdminConfig, providerId: string): ProviderRouteTargets {
  const custom = cfg.customProviders?.[providerId];
  const enabled = new Set([...(custom?.models || []), ...(cfg.customModels?.[providerId] || [])]);
  const all = new Set(enabled);
  for (const key of Object.keys(cfg.modelStates || {})) {
    if (!key.startsWith(`${providerId}/`)) continue;
    all.add(key.slice(providerId.length + 1));
  }
  const present = (modelId: string) => cfg.modelStates?.[`${providerId}/${modelId}`]?.enabled !== false;
  return {
    models: Array.from(all).filter(present),
    allModels: Array.from(all),
  };
}

/**
 * Applies a manual override for one model (`src = override`, never recomputed
 * automatically). `kind`/`caps`/`ctx` are optional; any explicit value in the
 * patch switches the entry to override provenance.
 */
export async function setModelOverride(
  env: EnvBindings,
  target: ModelTargetInput,
): Promise<{ ok: boolean; canonicalId: string; routes: number } | null> {
  const kv = kvFor(env);
  if (!kv) return null;
  try {
    const result = await compileTargets(kv, [target], { useDict: false });
    return { ok: true, canonicalId: canonOf(target.providerId, target.modelId), routes: result.routesWritten };
  } catch (err) {
    console.error("[models] setModelOverride failed:", err);
    return null;
  }
}

/** Refreshes the `chat` list from `all` (see `deriveChatList`) and returns it. */
export async function listBodyFor(env: EnvBindings, endpoint: ListEndpoint): Promise<string | null> {
  const kv = kvFor(env);
  if (!kv) return null;
  if (endpoint !== "chat") {
    const raw = await kv.get(`${LIST_PREFIX}${endpoint}`);
    return raw;
  }
  const all = await kv.get(`${LIST_PREFIX}all`);
  if (all === null) return null;
  const derived = deriveChatList(all);
  const stored = await kv.get(`${LIST_PREFIX}chat`);
  if (stored !== derived) await kv.put(`${LIST_PREFIX}chat`, derived).catch(() => {});
  return derived;
}

/** Canonical id of a provider/model pair (useful for model toggles). */
export function canonOf(providerId: string, modelId: string): string {
  const prefix = `${providerId}/`;
  return canonicalId(modelId.startsWith(prefix) ? modelId.slice(prefix.length) : modelId, []);
}

/**
 * Provider ids present in the compiled route store (the `provider/model` part
 * before the first `/` of each route name), plus provider ids recorded in the
 * model metadata (a provider with no route yet).
 */
export async function listCompiledProviders(kv: DictKv): Promise<string[]> {
  const providers = new Set<string>();
  const prefixes = ["model:route:"];
  for (const prefix of prefixes) {
    let cursor: string | undefined;
    for (;;) {
      const page = await (kv as unknown as KVNamespace).list({ prefix, cursor, limit: 1000 });
      for (const key of page.keys ?? []) {
        const name = typeof key === "string" ? key : key.name;
        const id = name.slice(prefix.length).split("/")[0];
        if (id) providers.add(id);
      }
      if (page.list_complete || !page.cursor) break;
      cursor = page.cursor;
    }
  }
  try {
    const meta = await readMetaMapSafe(kv);
    for (const key of Object.keys(meta ?? {})) {
      const id = key.split("/")[0];
      if (id) providers.add(id);
    }
  } catch {
    // A missing/unreadable metadata map just means routes are the only source.
  }
  return Array.from(providers).sort();
}

/** Number of fragments in one compiled kind list (0 when `model:synced` is off). */
export async function countCompiledList(kv: DictKv, endpoint: string): Promise<number> {
  if (!(await readSynced(kv))) return 0;
  try {
    const { getModelList, normalizeStoredList } = await import("@/models/routeCache");
    const parsed = JSON.parse(normalizeStoredList(await getModelList(kv, endpoint as never))) as unknown;
    return Array.isArray(parsed) ? parsed.length : 0;
  } catch {
    return 0;
  }
}

/**
 * Coverage of the compiled store vs the enabled catalog, per provider: how
 * many targets the Sync loop would compile, how many have a `model:route:*`
 * row, and how many appear in the published `all` list. A provider that shows
 * up in the admin catalog but has `routes: 0` names the compile bug directly.
 */
export async function syncCoverage(
  kv: DictKv,
  cfg: AdminConfig,
): Promise<Array<{ provider: string; enabled: number; routes: number; listed: number }>> {
  const perProvider = new Map<string, { enabled: number; routes: number; listed: number }>();
  const bump = (provider: string, field: "enabled" | "routes" | "listed") => {
    const row = perProvider.get(provider) ?? { enabled: 0, routes: 0, listed: 0 };
    row[field] += 1;
    perProvider.set(provider, row);
  };

  for (const target of enabledTargets(cfg)) bump(target.providerId, "enabled");

  // Routes: list once (names only, no values).
  const routeNames = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = await (kv as unknown as KVNamespace).list({ prefix: ROUTE_PREFIX, cursor, limit: 1000 });
    for (const key of page.keys ?? []) {
      const name = typeof key === "string" ? key : key.name;
      const bare = name.slice(ROUTE_PREFIX.length);
      const provider = bare.split("/")[0];
      if (provider) {
        routeNames.add(bare);
        bump(provider, "routes");
      }
    }
    if (page.list_complete || !page.cursor) break;
    cursor = page.cursor;
  }

  // Published rows: the `all` list (ids only).
  try {
    const raw = await kv.get(`${LIST_PREFIX}all`);
    const parsed = raw ? (JSON.parse(normalizeStoredList(raw)) as unknown) : [];
    for (const item of Array.isArray(parsed) ? parsed : []) {
      const text = typeof item === "string" ? item : JSON.stringify(item);
      const id = entryId(text);
      const provider = id.split("/")[0];
      if (provider) bump(provider, "listed");
    }
  } catch {
    // An absent list shows as 0 and is the point of this report.
  }

  return Array.from(perProvider.entries())
    .map(([provider, row]) => ({ provider, ...row }))
    .sort((a, b) => a.enabled - b.enabled || a.provider.localeCompare(b.provider));
}
