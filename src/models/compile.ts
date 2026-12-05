/**
 * Compile model routes into the KV store (write path, Phase 3).
 *
 * Storage (approved): KV `OMNI_KEYS`, no D1, no Durable Object.
 *  - `model:meta`             canonical id → [kind, caps, ctx, src, v]
 *  - `model:groups`           ALL fallback groups in one value:
 *                             `{ "<bare name>": [{p: provider, u: upstream}] }`
 *  - `model:route:<name>`     callable name → {"k","c","x","g","t":[[p,u]]}
 *  - `model:list:<endpoint>`  JSON array of ready-made `/v1/models` fragments
 *
 * Only the bare name has a group: a pinned name (`provider/model`) always has
 * exactly one target, so its route is sufficient and no group key is written.
 * Groups are only read/written on the admin path, hence one key (`model:groups`)
 * instead of one key per group.
 *
 * KV Free allows 1000 writes/day, so only keys whose content actually changed
 * are written (dirty diff) and every batch reads its state with plural `get`s.
 */

import { classifyModel } from "./classify";
import { canonicalId, routeGroup } from "./normalize";
import {
  DICT_MAX_TARGETS,
  patchMetaMap,
  readMetaMap,
  readMetaMapSafe,
  resolveFromDict,
  type DictKv,
} from "./dict";
import {
  KIND,
  SRC,
  fromTuple,
  isReclassifiable,
  toTuple,
  type MetaTuple,
  type ModelMeta,
} from "./types";

export const ROUTE_PREFIX = "model:route:";
export const GROUPS_KEY = "model:groups";
/** Legacy per-group keys (read for cleanup, never written). */
export const GROUP_PREFIX = "model:group:";
export const LIST_PREFIX = "model:list:";
export const META_KEY = "model:meta";
/** Set once a built-in Sync ran; `/v1/models` uses compiled lists only after. */
export const SYNCED_KEY = "model:synced";

/** Reads the `synced` flag (a compiled list is authoritative only after it). */
export async function readSynced(kv: DictKv): Promise<boolean> {
  try {
    const raw = await kv.get(SYNCED_KEY);
    return raw === "1" || raw === "true";
  } catch {
    return false;
  }
}

/** Marks the compiled lists authoritative (called by a full Sync). */
export async function markSynced(kv: DictKv): Promise<void> {
  await kv.put(SYNCED_KEY, "1");
}

export type GroupMap = Record<string, GroupMember[]>;

export interface GroupMember {
  p: string;
  u: string;
}

/**
 * Reads `model:groups` (1 read). A malformed value raises instead of looking
 * like "no groups" (rewriting from empty would orphan every fallback group);
 * writers use `readGroupsSafe`, which rebuilds it.
 */
export async function readGroups(kv: DictKv): Promise<GroupMap> {
  const raw = await kv.get(GROUPS_KEY);
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("model:groups is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("model:groups is not an object map");
  }
  const out: GroupMap = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!Array.isArray(value)) continue;
    const members = value.filter(
      (item): item is GroupMember =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as GroupMember).p === "string" &&
        typeof (item as GroupMember).u === "string",
    );
    if (members.length > 0) out[key] = members;
  }
  return out;
}

/** Safe variant: `null` when the stored groups are corrupt (never "no groups"). */
export async function readGroupsSafe(kv: DictKv): Promise<GroupMap | null> {
  try {
    return await readGroups(kv);
  } catch {
    return null;
  }
}

export async function writeGroupsIfChanged(
  kv: DictKv,
  groups: GroupMap,
  previous?: GroupMap,
): Promise<boolean> {
  const next = JSON.stringify(groups);
  if (previous && JSON.stringify(previous) === next) return false;
  await kv.put(GROUPS_KEY, next);
  return true;
}

/** Endpoints a `/v1/models` list can be built for. */
export const LIST_ENDPOINTS = ["all", "chat", "embedding", "image", "stt", "tts", "decision", "rerank"] as const;
export type ListEndpoint = (typeof LIST_ENDPOINTS)[number];

/** The default list hides decision/rerank (they would clutter chat UIs). */
const LIST_BITS: Record<ListEndpoint, number> = {
  all: KIND.CHAT | KIND.EMBEDDING | KIND.IMAGE | KIND.STT | KIND.TTS,
  chat: KIND.CHAT,
  embedding: KIND.EMBEDDING,
  image: KIND.IMAGE,
  stt: KIND.STT,
  tts: KIND.TTS,
  decision: KIND.DECISION,
  rerank: KIND.RERANK,
};

export interface CompiledRoute {
  /** Endpoint bitmask. */
  k: number;
  /** Intersection of the targets' caps. */
  c: number;
  /** Smallest non-zero target context window (0 = unknown). */
  x: number;
  /** Fallback group key (the bare model name for pinned routes). */
  g: string;
  /** Targets: [providerId, upstreamModelId]. */
  t: Array<[string, string]>;
}

export interface ModelTargetInput {
  providerId: string;
  /** Model id as stored in customModels / customProviders[].models. */
  modelId: string;
  /** Manual override (src = override, never recomputed). */
  override?: { kind?: number; caps?: number; ctx?: number };
  /** Context length reported by the provider's own discovery (src = default). */
  discoveredCtx?: number;
  /** Context window from the model's catalog/docs (known: src <= family). */
  catalogCtx?: number;
}

export interface CompileResult {
  routesWritten: number;
  routesSkipped: number;
  groupsWritten: number;
  groupsSkipped: number;
  routesDeleted: string[];
  listsWritten: ListEndpoint[];
  names: string[];
  metaClassified: number;
  unknownModels: string[];
  dict: {
    attempted: boolean;
    status: string;
    resolved: number;
    error?: string;
    /** Canonical ids the dictionary resolved (may carry no context window). */
    validated?: string[];
    /** Canonical ids the dictionary does not know. */
    pending?: string[];
  };
  kvReads: number;
}

export interface CompileCounters {
  reads: number;
  writes: number;
}

const collator = new Intl.Collator("en");

const intersectionCaps = (caps: number[]): number =>
  caps.length === 0 ? 0 : caps.reduce((acc, value) => acc & value, caps[0]);

const smallestCtx = (ctxs: number[]): number => {
  const known = ctxs.filter((n) => n > 0);
  return known.length === 0 ? 0 : Math.min(...known);
};

/**
 * The model id as the provider's API expects it: drop our own provider prefix
 * only (`river/deepseek-ai/x` → `deepseek-ai/x`). Vendor namespaces inside the
 * id (`@cf/baai/bge-m3`) stay, because that is what the provider receives.
 */
export function upstreamModelId(input: ModelTargetInput): string {
  const prefix = `${input.providerId}/`;
  return input.modelId.startsWith(prefix) ? input.modelId.slice(prefix.length) : input.modelId;
}

/** Canonical id used for metadata lookups (vendor namespaces stripped). */
export function metaCanonFor(input: ModelTargetInput): string {
  return canonicalId(upstreamModelId(input), []);
}

/**
 * Case variants of one model (`llama-3.3-70B` and `llama-3.3-70b` canonicalise to
 * the same lowercase id) must not overwrite each other in `model:meta`. The
 * first variant keeps the canonical id; later ones get a `~<provider>` suffix.
 * `lookup` holds the primary cases seen in this batch, keyed by canonical id.
 */
function metaKeyFor(
  input: ModelTargetInput,
  metas: Map<string, unknown>,
  lookup: Map<string, string>,
): string {
  const canon = metaCanonFor(input);
  if (!canon) return "";
  const provider = input.providerId.toLowerCase();
  const exact = canonicalId(upstreamModelId(input), []).toLowerCase();
  const raw = upstreamModelId(input).toLowerCase();
  // Same case as the canonical id (or the case a previous variant used): share.
  if (raw === exact || lookup.get(exact) === raw) {
    lookup.set(exact, lookup.get(exact) ?? raw);
    return exact;
  }
  const current = lookup.get(exact);
  if (current === undefined) {
    lookup.set(exact, raw);
    return exact;
  }
  let key = `${exact}~${provider}`;
  const seen = new Set<string>();
  while (metas.has(key) || seen.has(key)) {
    seen.add(key);
    key = `${key.slice(0, key.lastIndexOf("~") + 1)}${provider}${seen.size + 1}`;
  }
  return key;
}

/** The callable names of one model: `provider/model` plus the bare group name. */
export function namesForTarget(input: ModelTargetInput): { pinned: string; bare: string } {
  const upstream = upstreamModelId(input);
  return {
    pinned: `${input.providerId}/${upstream}`,
    bare: canonicalId(upstream, []),
  };
}

/** JSON for one `/v1/models` entry (OpenAI fields plus additive ones). */
export function fragForRoute(name: string, route: CompiledRoute, ownedBy = "router"): string {
  const ctx = route.x > 0 ? `,"context_length":${route.x}` : "";
  return `{"id":${JSON.stringify(name)},"object":"model","owned_by":${JSON.stringify(ownedBy)},"kind":${route.k},"caps":${route.c}${ctx}}`;
}

/** The `id` field of a stored fragment (no full JSON.parse needed). */
export function entryId(frag: string): string {
  const start = frag.indexOf('"id":"');
  if (start < 0) return frag;
  const from = start + 6;
  const end = frag.indexOf('"', from);
  return end < 0 ? frag : frag.slice(from, end);
}

/**
 * Patches the stored `/v1/models` lists: changed routes are (re)inserted in the
 * lists that match their kind, deleted ids are removed. Each list is a JSON
 * array of fragments — small enough to patch by id without reading the groups —
 * and only lists whose content changed are written.
 */
export async function patchLists(
  kv: DictKv | undefined,
  listValues: Map<string, string | null>,
  routes: Array<[string, CompiledRoute]>,
  deletedIds: string[] = [],
): Promise<ListEndpoint[]> {
  const writes: ListEndpoint[] = [];
  const deleted = new Set(deletedIds);
  // `all` holds the chat entries too, so the `chat` list is derived from the new
  // `all` value (written first) instead of costing a second KV write.
  //
  // Write budget (Free = 1000 KV writes/day): Add Model = meta + groups +
  // 2 routes + `all`; the `chat` body is cached beside it in the same isolate
  // and refreshed lazily on the read path (see `deriveChatList`).
  const live = new Map<string, string[]>();
  const load = (endpoint: ListEndpoint): string[] => {
    const cached = live.get(endpoint);
    if (cached) return cached;
    const stored = listValues.get(`${LIST_PREFIX}${endpoint}`) || "[]";
    let entries: string[] = [];
    try {
      const parsed: unknown = JSON.parse(stored);
      if (Array.isArray(parsed)) entries = parsed.filter((item): item is string => typeof item === "string");
    } catch {
      entries = [];
    }
    live.set(endpoint, entries);
    return entries;
  };

  const changed: ListEndpoint[] = [];
  for (const endpoint of LIST_ENDPOINTS) {
    if (endpoint === "chat") continue;
    const stored = listValues.get(`${LIST_PREFIX}${endpoint}`) || null;
    const touched = routes.some(([, route]) => (route.k & LIST_BITS[endpoint]) !== 0);
    if (!touched && !(deleted.size > 0 && stored !== null)) continue;

    const byId = new Map<string, string>();
    for (const frag of load(endpoint)) {
      const id = entryId(frag);
      if (!deleted.has(id)) byId.set(id, frag);
    }
    for (const [name, route] of routes) {
      if ((route.k & LIST_BITS[endpoint]) !== 0) byId.set(name, fragForRoute(name, route));
      else byId.delete(name);
    }
    const next = Array.from(byId.entries())
      .sort((a, b) => collator.compare(a[0], b[0]))
      .map(([, frag]) => frag);
    live.set(endpoint, next);
    const nextJson = JSON.stringify(next);
    if (nextJson === (stored || "[]")) continue;
    if (kv) await kv.put(`${LIST_PREFIX}${endpoint}`, nextJson);
    writes.push(endpoint);
    changed.push(endpoint);
  }

  return writes;
}

/**
 * The `chat` list is a projection of `all` (chat-kind fragments), so it is
 * derived on read and never rewritten per change: `all` changes are rare and
 * the read path already caches for 60 s.
 */
export function deriveChatList(allList: string): string {
  return JSON.stringify(chatFragments(allList));
}

/** The chat-kind fragments of an `all` list (no parse of the payload). */
function chatFragments(allList: string): string[] {
  let entries: unknown;
  try {
    entries = JSON.parse(allList);
  } catch {
    return [];
  }
  if (!Array.isArray(entries)) return [];
  return entries.filter((frag): frag is string => typeof frag === "string" && fragmentKind(frag) === KIND.CHAT);
}

/** The `kind` field of a stored fragment (0 when absent). */
function fragmentKind(frag: string): number {
  const marker = '"kind":';
  const at = frag.indexOf(marker);
  if (at < 0) return 0;
  const end = frag.indexOf(",", at + marker.length);
  const raw = frag.slice(at + marker.length, end < 0 ? undefined : end).replace(/[}\s]/g, "");
  const value = Number(raw);
  return Number.isFinite(value) ? value : 0;
}

/**
 * Compiles a set of targets into route/group/list KV writes.
 *
 * `targets` must already be filtered to enabled models. Steps:
 *  1. classify unknown / family-grade canon ids (one `model:meta` read);
 *  2. optionally resolve up to `DICT_MAX_TARGETS` unknown models from models.dev;
 *  3. merge targets into their groups and rebuild the routes of touched groups;
 *  4. write only changed `model:route:*` / `model:group:*` keys;
 *  5. patch only the `/v1/models` lists whose content changed.
 */
export async function compileTargets(
  kv: DictKv | undefined,
  targets: ModelTargetInput[],
  options: {
    useDict?: boolean;
    forceDict?: boolean;
    now?: number;
    fetchImpl?: typeof fetch;
    /** Reclassify entries with src >= family even when they already exist. */
    reclassify?: boolean;
    metaMap?: Record<string, MetaTuple>;
    counters?: CompileCounters;
  } = {},
): Promise<CompileResult> {
  const counters = options.counters ?? { reads: 0, writes: 0 };
  // Meta read counts even when the caller pre-loaded it (it still did the work).
  counters.reads += 1;
  const result: CompileResult = {
    routesWritten: 0,
    routesSkipped: 0,
    groupsWritten: 0,
    groupsSkipped: 0,
    routesDeleted: [],
    listsWritten: [],
    names: [],
    metaClassified: 0,
    unknownModels: [],
    dict: { attempted: false, status: "ok", resolved: 0 },
    kvReads: 0,
  };
  if (targets.length === 0) return result;

  let rawMeta: Record<string, MetaTuple> = options.metaMap ? { ...options.metaMap } : {};
  if (!options.metaMap && kv) {
    // Writes must not fail on a corrupt map: it is rebuilt by this pass. The
    // read path and the dashboard use `readMetaMapSafe` and surface it instead.
    rawMeta = (await readMetaMapSafe(kv)) ?? {};
  }
  const metas = new Map<string, ModelMeta>();
  for (const [canon, tuple] of Object.entries(rawMeta)) {
    const parsed = fromTuple(tuple);
    if (parsed) metas.set(canon, parsed);
  }

  // --- classify ---------------------------------------------------------------
  const patches: Record<string, MetaTuple> = {};
  const canonByTarget = new Map<string, string>();
  const unknown: string[] = [];
  const canonCases = new Map<string, string>();

  for (const target of targets) {
    const canon = metaKeyFor(target, metas, canonCases);
    if (!canon) continue;
    canonByTarget.set(`${target.providerId}\u0000${target.modelId}`, canon);
    const existing = metas.get(canon) ?? null;

    if (target.override) {
      const classified = classifyModel({
        name: target.modelId,
        providerIds: [target.providerId],
        override: target.override,
      });
      patches[canon] = toTuple(classified);
      metas.set(canon, classified);
      result.metaClassified++;
      continue;
    }
    if (existing && !options.reclassify) continue;
    if (existing && !isReclassifiable(existing)) continue;
    if (!existing) unknown.push(target.modelId);
  }

  let dictEntries: Record<string, import("./types").DictEntry> = {};
  if (options.useDict && unknown.length > 0) {
    const dict = await resolveFromDict(kv, {
      unknownModels: unknown.slice(0, DICT_MAX_TARGETS),
      providerIds: Array.from(new Set(targets.map((t) => t.providerId))),
      force: options.forceDict,
      now: options.now,
      fetchImpl: options.fetchImpl,
    });
    dictEntries = dict.entries;
    result.dict = dict.result as CompileResult["dict"];
  }
  result.unknownModels = unknown;

  // Family pool: everything already known (never the model itself).
  const pool = Array.from(metas.entries()).map(([canon, meta]) => ({
    canon,
    kind: meta.kind,
    caps: meta.caps,
    ctx: meta.ctx,
    src: meta.src,
  }));

  for (const target of targets) {
    const canon = canonByTarget.get(`${target.providerId}\u0000${target.modelId}`);
    if (!canon) continue;
    const existing = metas.get(canon) ?? null;
    if (existing && !options.reclassify) continue;
    if (existing && !isReclassifiable(existing)) continue;
    const classified = classifyModel({
      name: target.modelId,
      providerIds: [target.providerId],
      dict: dictEntries[canon],
      family: pool,
      // A provider's own discovery wins as a temporary ctx (src = default) when
      // neither an override, the dictionary nor the family knows one.
      discoveredCtx: target.discoveredCtx,
      catalogCtx: target.catalogCtx,
    });
    patches[canon] = toTuple(classified);
    metas.set(canon, classified);
    result.metaClassified++;
    if (!pool.some((entry) => entry.canon === canon)) {
      pool.push({ canon, kind: classified.kind, caps: classified.caps, ctx: classified.ctx, src: classified.src });
    }
  }

  if (Object.keys(patches).length > 0 && kv) {
    await patchMetaMap(kv, patches);
    counters.writes++;
  }

  // --- groups (one bare group per model, stored in the single `model:groups`) --
  const touched: GroupMap = {};
  for (const target of targets) {
    const canon = canonByTarget.get(`${target.providerId}\u0000${target.modelId}`);
    if (!canon || !metas.has(canon)) continue;
    const { bare } = namesForTarget(target);
    const upstream = upstreamModelId(target);
    // Groups store the REAL upstream id of each provider (e.g. `@cf/...`), so
    // one `model:route:<bare>` read is enough to call the provider directly.
    // The bare name is the canonical id, which collapses providers that serve
    // the same model into one fallback group.
    const list = touched[bare] || [];
    if (!list.some((m) => m.p === target.providerId && m.u === upstream)) {
      list.push({ p: target.providerId, u: upstream });
    }
    touched[bare] = list;
  }

  const touchedNames = Object.keys(touched);
  if (touchedNames.length === 0) return result;

  const storedGroups = kv ? ((await readGroupsSafe(kv)) ?? {}) : {};
  const groups: GroupMap = { ...storedGroups };
  for (const name of touchedNames) {
    const merged = [...(groups[name] || [])];
    for (const member of touched[name]) {
      if (!merged.some((m) => m.p === member.p && m.u === member.u)) merged.push(member);
    }
    groups[name] = merged;
  }
  const groupsChanged = kv ? await writeGroupsIfChanged(kv, groups, storedGroups) : false;
  if (groupsChanged) {
    counters.writes++;
    result.groupsWritten = touchedNames.length;
  } else {
    result.groupsSkipped = touchedNames.length;
  }

  // --- routes -----------------------------------------------------------------
  const routeNames = new Set<string>(touchedNames);
  for (const name of touchedNames) {
    for (const member of groups[name] || []) routeNames.add(`${member.p}/${member.u}`);
  }
  const routeValues = kv
    ? await kv.get(Array.from(routeNames).map((n) => `${ROUTE_PREFIX}${n}`), "text")
    : new Map<string, string | null>();

  const routeWrites: Array<[string, string]> = [];
  const currentRoutes = new Map<string, CompiledRoute>();
  for (const name of routeNames) {
    // A pinned name (`provider/model`) has exactly one target, taken from the
    // name itself; a bare name falls back across its group members.
    const isPinned = !(name in groups);
    const targetsForName: GroupMember[] = isPinned
      ? [{ p: name.slice(0, name.indexOf("/")), u: name.slice(name.indexOf("/") + 1) }]
      : groups[name] || [];
    if (targetsForName.length === 0) continue;

    const targetMetas = targetsForName
      .map((member) => metas.get(canonicalId(member.u, [])) ?? null)
      .filter((m): m is ModelMeta => m !== null);
    if (targetMetas.length === 0) continue;

    const route: CompiledRoute = {
      k: targetMetas.map((m) => m.kind).reduce((acc, kind) => acc & kind, targetMetas[0].kind),
      c: intersectionCaps(targetMetas.map((m) => m.caps)),
      x: smallestCtx(targetMetas.map((m) => m.ctx)),
      g: isPinned ? routeGroup(name.slice(name.indexOf("/") + 1), []) : name,
      t: targetsForName.map((member) => [member.p, member.u] as [string, string]),
    };
    currentRoutes.set(name, route);
    result.names.push(name);
    const json = JSON.stringify(route);
    if (routeValues.get(`${ROUTE_PREFIX}${name}`) === json) {
      result.routesSkipped++;
    } else {
      routeWrites.push([`${ROUTE_PREFIX}${name}`, json]);
    }
  }

  if (kv) {
    for (const [key, value] of routeWrites) await kv.put(key, value);
    counters.writes += routeWrites.length;
  }
  result.routesWritten = routeWrites.length;

  // --- lists (only the endpoints whose fragments changed) ---------------------
  const listValues = kv
    ? await kv.get(LIST_ENDPOINTS.map((endpoint) => `${LIST_PREFIX}${endpoint}`), "text")
    : new Map<string, string | null>();
  result.listsWritten = await patchLists(kv, listValues, Array.from(currentRoutes.entries()), []);
  counters.writes += result.listsWritten.length;
  result.kvReads = counters.reads;

  return result;
}

export interface RemoveTargetResult {
  groupsTouched: string[];
  routesDeleted: string[];
  listsWritten: ListEndpoint[];
}

/**
 * Removes provider/model targets from every group they belong to. A route is
 * deleted only when nothing is left (the bare name survives while another
 * provider still serves the model). The lists are patched exactly.
 */
export async function removeTargets(
  kv: DictKv | undefined,
  targets: ModelTargetInput[],
): Promise<RemoveTargetResult> {
  const out: RemoveTargetResult = { groupsTouched: [], routesDeleted: [], listsWritten: [] };
  if (!kv || targets.length === 0) return out;

  // A removal must match the stored upstream id, which is not always the input
  // id (provider prefixes, vendor-qualified ids), so the group is the source of
  // truth: match by provider, then confirm the model by id or canonical id.
  const belongs = (removal: { providerId: string; upstream: string; canon: string }, member: GroupMember): boolean => {
    if (member.p !== removal.providerId) return false;
    return member.u === removal.upstream || canonicalId(member.u, []) === removal.canon;
  };
  const removals = targets.map((target) => ({
    providerId: target.providerId,
    upstream: upstreamModelId(target),
    canon: metaCanonFor(target),
  }));

  const groups: GroupMap = (await readGroupsSafe(kv)) ?? {};
  const deletedRoutes = new Set<string>();
  let groupsChanged = false;

  for (const removal of removals) {
    // Bare groups that contain this provider's model.
    for (const [group, members] of Object.entries(groups)) {
      const kept = members.filter((member) => !belongs(removal, member));
      if (kept.length === members.length) continue;
      out.groupsTouched.push(group);
      groupsChanged = true;
      if (kept.length === 0) deletedRoutes.add(group);
      else groups[group] = kept;
      if (kept.length === 0) delete groups[group];
    }
    // Pinned routes of this provider are removed unconditionally (the exact
    // upstream spelling may differ, e.g. `@cf/...`), so list both spellings.
    deletedRoutes.add(`${removal.providerId}/${removal.upstream}`);
    deletedRoutes.add(`${removal.providerId}/${removal.canon}`);
  }

  if (groupsChanged) await writeGroupsIfChanged(kv, groups);
  for (const name of deletedRoutes) await kv.put(`${ROUTE_PREFIX}${name}`, "");
  out.routesDeleted = Array.from(deletedRoutes);

  const listValues = await kv.get(LIST_ENDPOINTS.map((endpoint) => `${LIST_PREFIX}${endpoint}`), "text");
  out.listsWritten = await patchLists(kv, listValues, [], out.routesDeleted);
  return out;
}

/** Splits work into batches of at most `limit` models (Sync cursor). */
export function batchTargets<T>(
  items: T[],
  cursor: number | undefined,
  limit = 30,
): { batch: T[]; nextCursor: number | null } {
  const start = Number.isFinite(cursor as number) && (cursor as number) > 0 ? Math.floor(cursor as number) : 0;
  const batch = items.slice(start, start + limit);
  const next = start + batch.length;
  return { batch, nextCursor: next < items.length ? next : null };
}

/** Talents still missing from `model:meta` (or family-grade when reclassifying). */
export function unknownCanonIds(
  meta: Record<string, MetaTuple>,
  targets: ModelTargetInput[],
): string[] {
  const out = new Set<string>();
  const lookup = new Map<string, string>();
  const keys = new Map<string, unknown>();
  for (const target of targets) {
    const canon = metaKeyFor(target, keys, lookup);
    if (!canon) continue;
    const tuple = meta[canon] ?? meta[metaCanonFor(target)];
    const existing = tuple ? fromTuple(tuple) : null;
    if (!existing || isReclassifiable(existing)) out.add(target.modelId);
  }
  return Array.from(out);
}

export { SRC };
