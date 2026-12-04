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
  readSynced,
  markSynced,
  batchTargets,
  compileTargets,
  deriveChatList,
  removeTargets,
  type CompileResult,
  type ListEndpoint,
  type ModelTargetInput,
} from "@/models/compile";
import { canonicalId } from "@/models/normalize";
import { PROVIDER_REGISTRY } from "@/config/providers";
import { getStaticCatalog } from "@/config/modelRegistry";

/** Provider/model pairs currently enabled in the config. */
export function enabledTargets(cfg: AdminConfig, onlyProviderId?: string): ModelTargetInput[] {
  const out: ModelTargetInput[] = [];
  const enabled = (providerId: string) => cfg.providerStates?.[providerId]?.enabled !== false;

  for (const providerId of Object.keys(cfg.customProviders || {})) {
    if (onlyProviderId && providerId !== onlyProviderId) continue;
    if (!enabled(providerId)) continue;
    for (const modelId of routeTargetsFor(cfg, providerId).models) out.push({ providerId, modelId });
  }

  // Built-in providers: their registry catalog (or static catalog) plus the
  // admin-added models, minus `removedModels` and disabled models. Without this
  // a compiled `/v1/models` list would hide every built-in model.
  for (const providerId of Object.keys(PROVIDER_REGISTRY)) {
    if (onlyProviderId && providerId !== onlyProviderId) continue;
    if (cfg.customProviders?.[providerId]) continue;
    if (!enabled(providerId)) continue;
    const removed = new Set(cfg.removedModels?.[providerId] || []);
    const base = [
      ...(PROVIDER_REGISTRY[providerId]?.models || []),
      ...(getStaticCatalog(providerId) || []),
      ...(cfg.customModels?.[providerId] || []),
    ];
    for (const modelId of new Set(base)) {
      if (removed.has(modelId)) continue;
      if (cfg.modelStates?.[`${providerId}/${modelId}`]?.enabled === false) continue;
      out.push({ providerId, modelId });
    }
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
 * Compiles a provider's models (Add Model, Sync, provider enable).
 *
 * Returns the compile summary, or null when the write path is not configured.
 */
export async function compileProviderModels(
  env: EnvBindings,
  cfg: AdminConfig,
  providerId: string,
  options: { useDict?: boolean; forceDict?: boolean; reclassify?: boolean } = {},
): Promise<CompileResult | null> {
  const kv = kvFor(env);
  if (!kv) return null;
  try {
    const targets = enabledTargets(cfg, providerId);
    if (targets.length === 0) return null;
    return await compileTargets(kv, targets, {
      useDict: options.useDict ?? true,
      forceDict: options.forceDict,
      reclassify: options.reclassify,
    });
  } catch (err) {
    console.error("[models] compileProviderModels failed:", err);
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
    const result = await compileTargets(kv, batch, {
      useDict: options.useDict ?? false,
      reclassify: options.reclassify === true,
      forceDict: options.forceDict === true,
    });
    // The last page of a *built-in* sync makes the compiled lists authoritative
    // (`reclassify` never does: it rewrites rows without a full pass).
    if (nextCursor === null && !providerId && !options.reclassify) {
      await markSynced(kv).catch(() => {});
    }
    return { processed: batch.length, nextCursor, names: result.names, synced: await readSynced(kv) };
  } catch (err) {
    console.error("[models] syncModelsBatch failed:", err);
    return null;
  }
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
