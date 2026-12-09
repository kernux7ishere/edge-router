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
import { getMany } from "./kvBatch";
import { normalizeStoredList } from "./routeCache";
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

const SYNCED_CACHE_TTL_MS = 60_000;
const syncedCacheByKv = new WeakMap<object, { synced: boolean; expires: number }>();

/** Reads the `synced` flag (caches `true` for 60 s per KV binding; never caches `false`). */
export async function readSynced(kv: DictKv): Promise<boolean> {
  const now = Date.now();
  const cached = syncedCacheByKv.get(kv as unknown as object);
  if (cached && cached.synced && cached.expires > now) return true;
  try {
    const raw = await kv.get(SYNCED_KEY);
    const synced = raw === "1" || raw === "true";
    if (synced) {
      syncedCacheByKv.set(kv as unknown as object, { synced: true, expires: now + SYNCED_CACHE_TTL_MS });
    } else {
      syncedCacheByKv.delete(kv as unknown as object);
    }
    return synced;
  } catch {
    return false;
  }
}

/** Marks the compiled lists authoritative (called by a full Sync). */
export async function markSynced(kv: DictKv): Promise<void> {
  await kv.put(SYNCED_KEY, "1");
  syncedCacheByKv.set(kv as unknown as object, { synced: true, expires: Date.now() + SYNCED_CACHE_TTL_MS });
}

/** Runs KV put batches with bounded concurrency (or atomic batch via `putMany` when supported, e.g. D1). */
async function putManyBounded(kv: DictKv, entries: Array<[string, string]>, concurrency = 8): Promise<void> {
  if (entries.length === 0) return;
  if (kv.putMany) {
    await kv.putMany(entries);
    return;
  }
  for (let i = 0; i < entries.length; i += concurrency) {
    await Promise.all(entries.slice(i, i + concurrency).map(([key, value]) => kv.put(key, value)));
  }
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
export const LIST_ENDPOINTS = [
  "all",
  "chat",
  "embedding",
  "image",
  "stt",
  "tts",
  "decision",
  "rerank",
  "moderation",
] as const;
export type ListEndpoint = (typeof LIST_ENDPOINTS)[number];

/** The default list hides decision/rerank (they would clutter chat UIs). */
export const LIST_BITS: Record<ListEndpoint, number> = {
  all: KIND.CHAT | KIND.EMBEDDING | KIND.IMAGE | KIND.STT | KIND.TTS,
  chat: KIND.CHAT,
  embedding: KIND.EMBEDDING,
  image: KIND.IMAGE,
  stt: KIND.STT,
  tts: KIND.TTS,
  decision: KIND.DECISION,
  rerank: KIND.RERANK,
  // Guard classifiers: reachable only through POST /v1/moderations, so they
  // stay out of `all`/`chat` (kind NONE had no list at all before).
  moderation: KIND.MODERATION,
};

export interface CompiledRoute {
  /**
   * Endpoint bitmask: the UNION of the targets' kinds (R6). A provider that
   * classifies a model as chat and another that classifies it as embedding
   * must both stay reachable, so the route is callable on either endpoint and
   * the per-target kind (`t[n][2]`) decides who actually serves each call.
   */
  k: number;
  /** Intersection of the targets' caps. */
  c: number;
  /** Smallest non-zero target context window (0 = unknown). */
  x: number;
  /** Fallback group key (the bare model name for pinned routes). */
  g: string;
  /**
   * Targets: `[providerId, upstreamModelId, kind?, ctx?]`. The optional third
   * element is the target's own endpoint kind (omitted when it equals the
   * route kind, so single-kind routes keep its compact form); the optional
   * fourth is its own context window (0/absent when unknown).
   */
  t: Array<[string, string] | [string, string, number] | [string, string, number, number]>;
}

/** The target's own kind, falling back to the route kind for legacy entries. */
export function routeTargetKind(route: CompiledRoute, target: CompiledRoute["t"][number]): number {
  const kind = target[2];
  return typeof kind === "number" && kind > 0 ? kind : route.k;
}

/** Targets of the route that can serve `bit` (kind gate, R6). */
export function routeTargetsForBit(route: CompiledRoute, bit: number): CompiledRoute["t"] {
  if (bit === 0) return route.t;
  return route.t.filter((target) => (routeTargetKind(route, target) & bit) !== 0);
}

/**
 * Serialized target, in the compact form when its kind/ctx add nothing over
 * the route-level values.
 */
function serializeTarget(
  member: GroupMember,
  routeKind: number,
  kind: number,
  ctx = 0,
): CompiledRoute["t"][number] {
  const kindPart = kind === routeKind ? undefined : kind;
  if (typeof kindPart !== "number" && !(ctx > 0)) return [member.p, member.u];
  // The kind slot is always explicit once the tuple grows (a per-target ctx
  // that the route-level `x` cannot express).
  return [member.p, member.u, kindPart ?? routeKind, ctx > 0 ? ctx : 0];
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
  /**
   * Key of this target's `model:meta` entry, when it differs from the model's
   * canonical id (the pinned `provider/model` name). Set by `pinnedTargetInput`
   * so one provider's kind never decides the whole bare route.
   */
  baseKey?: string;
}

/**
 * The target as the pinned route (`provider/model`) sees it: its kind override
 * and its metadata live under its own key, while the bare fallback group keeps
 * the canonical-id metadata of every member (R6).
 */
export function pinnedTargetInput(target: ModelTargetInput): ModelTargetInput {
  return { ...target, baseKey: `${target.providerId}/${upstreamModelId(target)}`.toLowerCase() };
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

/** Identity of one compile input (provider + model id, kind key included). */
function targetKey(target: ModelTargetInput): string {
  return `${target.providerId}\u0000${target.modelId}\u0000${target.baseKey ?? ""}`;
}

/**
 * Route of a group: the UNION of its targets' kinds (R6), each target keeping
 * its own kind (`t[n][2]`) and ctx (`t[n][3]`).
 */
function buildRoute(
  name: string,
  members: GroupMember[],
  meta: Map<string, ModelMeta>,
  storedRaw?: string | null,
): CompiledRoute | null {
  const previous = parseRouteValue(storedRaw);
  const entries = members.map((member) => {
    // The member's OWN row first (a pinned override is private to it, R6).
    const ownKey = meta.get(`${member.p}/${member.u}`);
    if (ownKey) return { member, meta: ownKey };
    const shared = meta.get(canonicalId(member.u, []));
    if (shared) return { member, meta: shared };
    // A member this pass did not classify (or that predates the pinned-key
    // metadata) keeps the values its route entry had.
    const before = previous?.t.find((entry) => entry[0] === member.p && entry[1] === member.u);
    const kind = before?.[2];
    if (typeof kind !== "number") return { member, meta: null as ModelMeta | null };
    const ctx = before?.[3];
    return { member, meta: { kind, caps: 0, ctx: typeof ctx === "number" ? ctx : 0, src: SRC.DEFAULT } };
  });
  if (entries.every((entry) => entry.meta === null)) return null;
  const kinds = entries.map((entry) => kindsForTarget(entry.meta?.kind ?? 0));
  const routeKind = routeKindFor(kinds);
  const known = entries.filter((entry) => entry.meta).map((entry) => entry.meta!);
  const isPinned = members.length === 1 && name.includes("/") && name.slice(name.indexOf("/") + 1) === members[0].u;
  return {
    k: routeKind,
    c: intersectionCaps(known.map((m) => m.caps)),
    x: smallestCtx(known.map((m) => m.ctx)),
    g: isPinned ? routeGroup(name.slice(name.indexOf("/") + 1), []) : name,
    t: entries.map((entry) => serializeTarget(entry.member, routeKind, entry.meta?.kind ?? 0, entry.meta?.ctx ?? 0)),
  };
}

/** The stored route of a bare group (pre-pass values for members with no metadata). */
function parseRouteValue(raw: string | null | undefined): CompiledRoute | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as CompiledRoute;
    return parsed && typeof parsed.k === "number" && Array.isArray(parsed.t) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * The kinds one target serves. The classifier's kind is the model's *native*
 * kind; nothing is widened here — a decision model only appears on chat when
 * its own kind says so (`chat|decision`), and an embedding model is never
 * listed as a chat model. Multi-kind therefore stays faithful to the data.
 */
export function kindsForTarget(kind: number): number {
  return kind;
}

/**
 * Builds the kind lists from the compiled store itself when the stored
 * `model:list:*` keys are missing (a sync that never finished, or one written
 * by an older build that only knew `provider/model` route rows).
 *
 * Without this the read path fell back to the legacy catalog, which imports
 * nothing from the store — the live symptom was `/v1/models` answering ~205
 * catalog models while the admin view showed the compiled store with every
 * provider, gemini included.
 *
 * Sources: the pinned `provider/model` rows of `model:meta` (current builds)
 * and the `model:route:*` names (older builds).
 */
export async function listEntriesFromStore(kv: DictKv): Promise<Record<ListEndpoint, string[]>> {
  const out: Record<ListEndpoint, string[]> = {
    all: [],
    chat: [],
    embedding: [],
    image: [],
    stt: [],
    tts: [],
    decision: [],
    rerank: [],
    moderation: [],
  };
  const entries = new Map<string, string>();
  const add = (name: string, kind: number) => {
    if (entries.has(name)) return;
    const union = kindsForTarget(kind || KIND.CHAT);
    const frag = fragForRoute(name, { k: union, c: 0, x: 0, t: [], g: name });
    entries.set(name, frag);
    // File by KIND, not by list name: `all` holds the default (chat + media)
    // kinds only, while decision/rerank are reachable solely through their own
    // list. Treating `all` as "every model" put a decision model into the
    // derived `all` (and therefore into chat) with no metadata behind it.
    for (const endpoint of LIST_ENDPOINTS) {
      // `chat` is derived from `all` at the end (it is never stored).
      if (endpoint === "chat") continue;
      if ((union & LIST_BITS[endpoint]) !== 0) out[endpoint].push(frag);
    }
  };

  const meta = (await readMetaMapSafe(kv)) ?? {};
  for (const [key, tuple] of Object.entries(meta)) {
    const value = fromTuple(tuple);
    if (value) add(key, value.kind);
  }

  // Older stores: the route key itself is the authority. A route whose model
  // is already classified keeps that kind (a partial sync must not re-file a
  // decision route as chat); only an unknown route defaults to chat.
  const routes = await (kv as unknown as KVNamespace).list({ prefix: ROUTE_PREFIX, limit: 1000 });
  const knownKind = (name: string): number | null => {
    const slash = name.indexOf("/");
    const upstream = slash > 0 ? name.slice(slash + 1) : name;
    for (const key of [name, upstream, canonicalId(upstream, [])]) {
      const tuple = meta[key];
      const value = tuple ? fromTuple(tuple) : null;
      if (value) return value.kind;
    }
    return null;
  };
  for (const item of routes.keys ?? []) {
    const name = typeof item === "string" ? item : item.name;
    const bare = name.slice(ROUTE_PREFIX.length);
    if (!bare || entries.has(bare)) continue;
    add(bare, knownKind(bare) ?? KIND.CHAT);
  }

  const sortFrags = (a: string, b: string) => collator.compare(entryId(a), entryId(b));
  for (const endpoint of LIST_ENDPOINTS) out[endpoint].sort(sortFrags);
  // `chat` is the chat-kind subset of `all` (derived, like the store's).
  out.chat = out.all.filter((frag) => (fragmentKindWithClass(frag) & KIND.CHAT) !== 0);
  return out;
}

/** Route kind of a set of targets: the UNION of their kinds (R6). */
export function routeKindFor(kinds: number[]): number {
  return kinds.reduce((acc, kind) => acc | kind, 0);
}

/** The pinned route name (`provider/upstream`) of a compile input. */
function pinnedRouteName(target: ModelTargetInput): string {
  return `${target.providerId}/${upstreamModelId(target)}`;
}

/** The single member a pinned route name describes (`p`, `u` at the first `/`). */
function pinnedMemberFor(name: string): GroupMember {
  const slash = name.indexOf("/");
  return slash < 0 ? { p: name, u: "" } : { p: name.slice(0, slash), u: name.slice(slash + 1) };
}

/**
 * Metadata key of every pinned route built with its own kind metadata
 * (`baseKey`). Kept in `model:meta` itself so no extra key/read is needed:
 * a pinned route's kind entry also carries its bare group name in `pinned`.
 */
type PinnedMetaTuple = MetaTuple & { pinned?: string };

async function readPinnedIndex(kv: DictKv | undefined): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!kv) return out;
  const raw = await readMetaMapSafe(kv);
  if (!raw) return out;
  for (const [canon, tuple] of Object.entries(raw)) {
    const pinned = (tuple as PinnedMetaTuple).pinned;
    if (typeof pinned === "string" && pinned) out.set(pinned, canon);
  }
  return out;
}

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
  /** Override for the base key (`metaKeyForBare`); defaults to `canonicalId`. */
  bareKey: string = canonicalId(upstreamModelId(input), []),
): string {
  const canon = metaCanonFor(input);
  if (!canon) return "";
  const provider = input.providerId.toLowerCase();
  const exact = bareKey;
  const raw = upstreamModelId(input).toLowerCase();
  // A pinned route with its own kind key (`target.baseKey`) records its key in
  // ITSELF: it must neither claim nor block the case slot of the bare group, or
  // the bare route would see a second variant without metadata (R6).
  const slot = input.baseKey ? `base\u0000${exact}` : exact;
  // Same case as the canonical id (or the case a previous variant used): share.
  if (raw === exact || lookup.get(slot) === raw) {
    lookup.set(slot, lookup.get(slot) ?? raw);
    return exact;
  }
  const current = lookup.get(slot);
  if (current === undefined) {
    lookup.set(slot, raw);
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

/**
 * The callable names of one model: `provider/model` and the bare group name.
 *
 * R5: the bare fallback group uses the conservative `routeGroup`, not
 * `canonicalId` — the latter strips version dates and quantization suffixes
 * (`model-2026-01-01` vs `model-2026-02-01`, `-fp8` vs `-bf16`) and merged
 * genuinely different variants into one fallback group. `canon` is the
 * metadata key (`canonicalId`), still used for classification.
 */
export function namesForTarget(input: ModelTargetInput): { pinned: string; bare: string; canon: string } {
  const upstream = upstreamModelId(input);
  return {
    pinned: input.baseKey ? pinnedRouteName(input) : `${input.providerId}/${upstream}`,
    bare: routeGroup(upstream, []),
    canon: canonicalId(upstream, []),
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
      const parsed: unknown = JSON.parse(normalizeStoredList(stored));
      if (Array.isArray(parsed)) entries = parsed.filter((item): item is string => typeof item === "string");
    } catch {
      entries = [];
    }
    live.set(endpoint, entries);
    return entries;
  };

  const changed: ListEndpoint[] = [];
  const listWrites: Array<[string, string]> = [];
  // Precompute serialized route fragments once instead of re-stringifying per endpoint.
  const fresh = new Map(routes.map(([name, route]) => [name, fragForRoute(name, route)]));
  for (const endpoint of LIST_ENDPOINTS) {
    if (endpoint === "chat") continue;
    const stored = listValues?.get(`${LIST_PREFIX}${endpoint}`) ?? null;
    const touched = routes.some(([, route]) => (route.k & LIST_BITS[endpoint]) !== 0);
    if (!touched && !(deleted.size > 0 && stored !== null)) continue;

    const byId = new Map<string, string>();
    for (const frag of load(endpoint)) {
      const id = entryId(frag);
      if (!deleted.has(id)) byId.set(id, frag);
    }
    for (const [name, route] of routes) {
      if ((route.k & LIST_BITS[endpoint]) !== 0) byId.set(name, fresh.get(name)!);
      else byId.delete(name);
    }
    // A route shared by several endpoints is rewritten in every list, and a
    // decision-only route rebuilt as `chat|decision` (a multi-kind override)
    // must not leave its old decision fragment behind: every list a stale copy
    // sits in takes the same new fragment.
    for (const [id, frag] of byId) {
      const next = fresh.get(id);
      if (next && next !== frag) byId.set(id, next);
    }
    const next = Array.from(byId.entries())
      .sort((a, b) => collator.compare(a[0], b[0]))
      .map(([, frag]) => frag);
    live.set(endpoint, next);
    const nextJson = JSON.stringify(next);
    if (nextJson === normalizeStoredList(stored)) continue;
    if (kv) listWrites.push([`${LIST_PREFIX}${endpoint}`, nextJson]);
    writes.push(endpoint);
    changed.push(endpoint);
  }
  if (kv && listWrites.length > 0) await putManyBounded(kv, listWrites);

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
  // `kind` is a bitmask: chat|decision etc. must still appear in the chat list.
  // String entries are the stored shape (read without parsing); a plain-object
  // entry (older/mock stores) is normalized to the canonical fragment text so
  // the derived list always has one shape.
  return entries
    .map((entry) => (typeof entry === "string" ? entry : JSON.stringify(entry)))
    .filter((frag) => (fragmentKindWithClass(frag) & KIND.CHAT) !== 0);
}

/** The `kind` field of a stored fragment (0 when absent). */
export function fragmentKind(frag: string): number {
  const marker = '"kind":';
  const at = frag.indexOf(marker);
  if (at < 0) return 0;
  const end = frag.indexOf(",", at + marker.length);
  const raw = frag.slice(at + marker.length, end < 0 ? undefined : end).replace(/[}\s]/g, "");
  const value = Number(raw);
  return Number.isFinite(value) ? value : 0;
}

/**
 * The kind of a fragment for list derivation: its own `kind`, or — when the
 * fragment predates the field — the kind implied by its id as classified now
 * (a label-less decision id must never fall into `all`/`chat` as a chat model).
 */
function fragmentKindWithClass(frag: string): number {
  const stored = fragmentKind(frag);
  if (stored !== 0) return stored;
  const id = entryId(frag);
  if (!id) return KIND.CHAT;
  return classifyModel({ name: id, providerIds: id.includes("/") ? [id.split("/")[0]] : [] }).kind || KIND.CHAT;
}

/**
 * Diagnostic: the id set of every kind list, plus the pairwise overlap between
 * `chat` and each other list. This is what "multi-kind overlap 0" is about — a
 * decision model is in `decision` only, so `chat ∩ decision` is empty unless a
 * model's kind is the multi-kind override `chat|decision`.
 *
 * Pure over the stored list values (`model:list:*` as read, or the result of
 * `listEntriesFromStore`); `chat` is derived exactly like the read path does.
 */
export function listDiagnostics(values: Partial<Record<ListEndpoint, string | null>>): {
  ids: Record<ListEndpoint, string[]>;
  chatOverlap: Record<Exclude<ListEndpoint, "all" | "chat">, string[]>;
} {
  const ids = {} as Record<ListEndpoint, string[]>;
  for (const endpoint of LIST_ENDPOINTS) {
    const raw =
      endpoint === "chat"
        ? deriveChatList(normalizeStoredList(values.all))
        : normalizeStoredList(values[endpoint]);
    const out: string[] = [];
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const frag of parsed) if (typeof frag === "string") out.push(entryId(frag));
      }
    } catch {
      // An unreadable list is an empty one, as on the read path.
    }
    ids[endpoint] = out.sort((a, b) => collator.compare(a, b));
  }
  const chatSet = new Set(ids.chat);
  const chatOverlap = {} as Record<Exclude<ListEndpoint, "all" | "chat">, string[]>;
  for (const endpoint of LIST_ENDPOINTS) {
    if (endpoint === "all" || endpoint === "chat") continue;
    chatOverlap[endpoint] = ids[endpoint].filter((id) => chatSet.has(id));
  }
  return { ids, chatOverlap };
}

/** What one target of a compile pass resolves to (kind/ctx per target, R6). */
interface TargetResolution {
  target: ModelTargetInput;
  /** `model:meta` key of this target's group (`canonicalId` of its upstream id). */
  groupKey: string;
  /** Key this target's OWN row is stored under (its pinned `provider/model`). */
  pinnedKey: string;
}

/**
 * Resolves the metadata every target reads (P1-R6), per target:
 *
 *  - the shared group row (`groupKey`) is the first resolution of the
 *    canonical model: an override of the first provider, or the stored
 *    classification (recomputed when its source may be). It never holds a
 *    second provider's values.
 *  - a target whose own kind key (`baseKey`, the admin pinned
 *    `provider/model` input) or whose override differs from the shared row
 *    gets its OWN row under `provider/upstream` (flagged `pinned` so a later
 *    pass finds it again).
 *
 * `unknown` lists the group keys that still need a classification.
 */
function resolveTargets(
  targets: ModelTargetInput[],
  metas: Map<string, ModelMeta>,
  requested: boolean,
): {
  resolutions: Map<string, TargetResolution>;
  /** Rows to write: the shared group rows and the per-target rows. */
  patches: Map<string, PinnedMetaTuple>;
  /** Group rows this pass resolved (keyed by groupKey). */
  resolved: Map<string, ModelMeta>;
  /** Per-target rows of this pass (keyed by the pinned name). */
  ownRows: Map<string, ModelMeta>;
  unknown: string[];
} {
  const resolutions = new Map<string, TargetResolution>();
  const patches = new Map<string, PinnedMetaTuple>();
  const resolved = new Map<string, ModelMeta>();
  const ownRows = new Map<string, ModelMeta>();
  const unknown: string[] = [];

  for (const target of targets) {
    const groupKey = metaCanonFor(target);
    if (!groupKey) continue;
    const pinnedKey = `${target.providerId}/${upstreamModelId(target)}`;
    resolutions.set(targetKey(target), { target, groupKey, pinnedKey });
    const pinnedName = pinnedRouteName(target);
    const stored = metas.get(groupKey) ?? null;
    // The stored classification of the target itself: a pinned target has its
    // own row, a plain one shares the group row.
    const storedOwn = target.baseKey ? metas.get(pinnedKey) ?? null : stored;

    // The shared row for this canonical model is already decided.
    const sharedDecided = resolved.has(groupKey);
    const sharedStored = stored !== null && !isReclassifiable(stored);

    if (target.override) {
      const classified = classifyModel({
        name: target.modelId,
        providerIds: [target.providerId],
        override: target.override,
      });
      // A pinned override (Add Model with an explicit kind) is private to that
      // provider: under its own `provider/model` key, never the shared row.
      if (target.baseKey) {
        ownRows.set(pinnedKey, classified);
        patches.set(pinnedKey, Object.assign([...toTuple(classified)], { pinned: pinnedName }) as PinnedMetaTuple);
      } else if (!sharedDecided && !sharedStored) {
        resolved.set(groupKey, classified);
        patches.set(groupKey, toTuple(classified));
      } else {
        // The shared row belongs to another target: this override is its own.
        ownRows.set(pinnedKey, classified);
        patches.set(pinnedKey, Object.assign([...toTuple(classified)], { pinned: pinnedName }) as PinnedMetaTuple);
      }
      metas.set(target.baseKey ? pinnedKey : sharedDecided || sharedStored ? pinnedKey : groupKey, classified);
      continue;
    }

    if (storedOwn && !isReclassifiable(storedOwn)) {
      if (target.baseKey) ownRows.set(pinnedKey, storedOwn);
      // The group row is the first target's classification: a plain target
      // provides it, a pinned one only when nobody else did.
      if (!sharedDecided) {
        if (!target.baseKey && stored && !isReclassifiable(stored)) resolved.set(groupKey, stored);
        else if (target.baseKey && !(stored && !isReclassifiable(stored))) resolved.set(groupKey, storedOwn);
        else if (stored && !isReclassifiable(stored)) resolved.set(groupKey, stored);
      }
      continue;
    }
    if (!sharedDecided) {
      if (stored && !isReclassifiable(stored)) {
        resolved.set(groupKey, stored);
        continue;
      }
      // Needs a classification (first pass reports it, the second writes it).
      if (requested) unknown.push(target.modelId);
      continue;
    }
  }
  return { resolutions, patches, resolved, ownRows, unknown };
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
    /** Kept for callers: entries with src >= family are always recomputed. */
    reclassify?: boolean;
    metaMap?: Record<string, MetaTuple>;
    counters?: CompileCounters;
  } = {},
): Promise<CompileResult> {
  const counters = options.counters ?? { reads: 0, writes: 0 };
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

  const storedMeta: Record<string, MetaTuple> = options.metaMap
    ? { ...options.metaMap }
    : kv
      ? ((await readMetaMapSafe(kv)) ?? {})
      : {};
  /**
   * The stored metadata, keyed by its group key AND by the pinned route that
   * owns it (`tuple.pinned`), so a per-target row is found by `provider/model`.
   */
  const metas = new Map<string, ModelMeta>();
  for (const [canon, tuple] of Object.entries(storedMeta)) {
    const parsed = fromTuple(tuple);
    if (!parsed) continue;
    const pin = (tuple as PinnedMetaTuple).pinned;
    if (typeof pin === "string" && pin) metas.set(pin, parsed);
    else metas.set(canon, parsed);
  }

  // --- classify (per target, R6) ---------------------------------------------
  const firstPass = resolveTargets(targets, metas, true);
  const unknown = firstPass.unknown;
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
  const { patches, resolved } = firstPass;

  // Classify the ids still unknown (or due a refresh): one row per group key.
  if (unknown.length > 0 || targets.some((t) => !resolved.has(metaCanonFor(t)) && !resolved.has(`${t.providerId}/${upstreamModelId(t)}`))) {
    const pool = Array.from(metas.entries()).map(([canon, meta]) => ({
      canon,
      kind: meta.kind,
      caps: meta.caps,
      ctx: meta.ctx,
      src: meta.src,
    }));
    const done = new Set<string>();
    for (const target of targets) {
      const groupKey = metaCanonFor(target);
      if (!groupKey || resolved.has(groupKey) || done.has(groupKey)) continue;
      const classified = classifyModel({
        name: target.modelId,
        providerIds: [target.providerId],
        dict: dictEntries[groupKey],
        family: pool,
        discoveredCtx: target.discoveredCtx,
        catalogCtx: target.catalogCtx,
      });
      done.add(groupKey);
      resolved.set(groupKey, classified);
      metas.set(groupKey, classified);
      patches.set(groupKey, toTuple(classified));
      result.metaClassified++;
    }
  }
  // R6 overrides from the first pass survive; the rest read their group row.
  for (const [pinnedKey, meta] of firstPass.ownRows) resolved.set(pinnedKey, meta);
  // Every target reads its own (pinned) key, then its group key.
  for (const resolution of firstPass.resolutions.values()) {
    const { groupKey, pinnedKey } = resolution;
    if (resolved.has(pinnedKey)) continue;
    const groupMeta = resolved.get(groupKey);
    if (groupMeta) resolved.set(pinnedKey, groupMeta);
  }

  if (patches.size > 0 && kv) {
    await patchMetaMap(kv, Object.fromEntries(patches));
    counters.writes++;
  }

  // --- groups (one bare group per model, stored in the single `model:groups`) --
  const touched: GroupMap = {};
  for (const target of targets) {
    const resolution = firstPass.resolutions.get(targetKey(target));
    if (!resolution || !resolved.has(resolution.pinnedKey)) continue;
    // R5: the bare fallback group is keyed by the conservative `routeGroup`,
    // not `canonicalId` (which strips version dates/quantization).
    const { bare } = namesForTarget(target);
    const upstream = upstreamModelId(target);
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
  // ≤ 100 keys per KV bulk call (GET_BULK limit): a big provider's first
  // compile touches more route names than that.
  const routeValues = kv
    ? await getMany(kv, Array.from(routeNames).map((n) => `${ROUTE_PREFIX}${n}`))
    : new Map<string, string | null>();

  const routeWrites: Array<[string, string]> = [];
  const currentRoutes = new Map<string, CompiledRoute>();
  for (const name of routeNames) {
    const isPinned = !(name in groups);
    const members: GroupMember[] = isPinned ? [pinnedMemberFor(name)] : groups[name] || [];
    if (members.length === 0) continue;
    if (isPinned && !resolved.has(name)) {
      // Pinned route built earlier: its kind lives in ITS own metadata row.
      const meta = metas.get(name);
      if (meta) resolved.set(name, meta);
    }
    const route = buildRoute(name, members, resolved, routeValues.get(`${ROUTE_PREFIX}${name}`));
    if (!route) continue;
    currentRoutes.set(name, route);
    result.names.push(name);
    const json = JSON.stringify(route);
    if (routeValues.get(`${ROUTE_PREFIX}${name}`) === json) {
      result.routesSkipped++;
    } else {
      routeWrites.push([`${ROUTE_PREFIX}${name}`, json]);
    }
  }
  if (kv && routeWrites.length > 0) {
    await putManyBounded(kv, routeWrites);
    counters.writes += routeWrites.length;
  }
  result.routesWritten = routeWrites.length;

  // --- lists (only the endpoints whose fragments changed) ---------------------
  const listValues = kv
    ? await getMany(kv, LIST_ENDPOINTS.map((endpoint) => `${LIST_PREFIX}${endpoint}`))
    : new Map<string, string | null>();
  result.listsWritten = await patchLists(kv, listValues, Array.from(currentRoutes.entries()), []);
  counters.writes += result.listsWritten.length;
  result.kvReads = counters.reads;

  return result;
}

export interface RemoveTargetResult {
  groupsTouched: string[];
  routesDeleted: string[];
  /** Bare routes rewritten because one of their members was removed (R4). */
  routesRebuilt?: string[];
  listsWritten: ListEndpoint[];
}

/**
 * Builds the route of one bare group from its current members: the union of
 * their kinds, with each target keeping its own kind (R6).
 */
function buildGroupRoute(name: string, members: GroupMember[], metas: Map<string, ModelMeta>): CompiledRoute | null {
  const entries = members.map((member) => ({ member, meta: metas.get(canonicalId(member.u, [])) ?? null }));
  if (entries.every((entry) => entry.meta === null)) return null;
  const kinds = entries.map((entry) => kindsForTarget(entry.meta?.kind ?? 0));
  const routeKind = routeKindFor(kinds);
  const known = entries.filter((entry) => entry.meta).map((entry) => entry.meta!);
  return {
    k: routeKind,
    c: intersectionCaps(known.map((meta) => meta.caps)),
    x: smallestCtx(known.map((meta) => meta.ctx)),
    g: name,
    t: entries.map((entry) => serializeTarget(entry.member, routeKind, entry.meta?.kind ?? 0, entry.meta?.ctx ?? 0)),
  };
}

/**
 * Removes provider/model targets from every group they belong to. A bare route
 * is rewritten from its remaining members, or deleted when nothing is left
 * (R4: a group with survivors used to keep a bare route that still listed the
 * removed provider, so a bare request kept reaching a disabled target). The
 * lists are patched exactly.
 */
export async function removeTargets(
  kv: DictKv | undefined,
  targets: ModelTargetInput[],
): Promise<RemoveTargetResult> {
  const out: RemoveTargetResult = { groupsTouched: [], routesDeleted: [], routesRebuilt: [], listsWritten: [] };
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
  const rebuiltGroups = new Set<string>();
  let groupsChanged = false;

  for (const removal of removals) {
    // Bare groups that contain this provider's model.
    for (const [group, members] of Object.entries(groups)) {
      const kept = members.filter((member) => !belongs(removal, member));
      if (kept.length === members.length) continue;
      out.groupsTouched.push(group);
      groupsChanged = true;
      if (kept.length === 0) {
        deletedRoutes.add(group);
        delete groups[group];
      } else {
        groups[group] = kept;
        rebuiltGroups.add(group);
      }
    }
    // Pinned routes of this provider are removed unconditionally (the exact
    // upstream spelling may differ, e.g. `@cf/...`), so list both spellings.
    deletedRoutes.add(`${removal.providerId}/${removal.upstream}`);
    deletedRoutes.add(`${removal.providerId}/${removal.canon}`);
  }
  // A group deleted here must not also be rebuilt from stale members.
  for (const group of deletedRoutes) rebuiltGroups.delete(group);

  if (groupsChanged) await writeGroupsIfChanged(kv, groups);

  const rebuildWrites: Array<[string, string]> = [];
  if (rebuiltGroups.size > 0) {
    const rawMeta = (await readMetaMapSafe(kv)) ?? {};
    const metas = new Map<string, ModelMeta>();
    for (const [canon, tuple] of Object.entries(rawMeta)) {
      const parsed = fromTuple(tuple);
      if (parsed) metas.set(canon, parsed);
    }
    for (const group of rebuiltGroups) {
      const route = buildGroupRoute(group, groups[group] || [], metas);
      if (!route) {
        // No member has metadata left: the group is not routable any more.
        deletedRoutes.add(group);
        continue;
      }
      rebuildWrites.push([`${ROUTE_PREFIX}${group}`, JSON.stringify(route)]);
    }
  }

  // Only clear route keys that actually hold a non-empty value in KV (saves
  // Free-tier KV writes when removing models whose duplicate spelling does not exist).
  const deleteKeys = Array.from(deletedRoutes).map((name) => `${ROUTE_PREFIX}${name}`);
  const existingDeletes = deleteKeys.length > 0 ? await getMany(kv, deleteKeys) : new Map<string, string | null>();
  const clearWrites: Array<[string, string]> = [];
  for (const key of deleteKeys) {
    const current = existingDeletes.get(key);
    if (current !== null && current !== undefined && current !== "") {
      clearWrites.push([key, ""]);
    }
  }
  await putManyBounded(kv, [...clearWrites, ...rebuildWrites]);
  out.routesDeleted = Array.from(deletedRoutes);
  out.routesRebuilt = rebuildWrites.map(([key]) => key.slice(ROUTE_PREFIX.length));

  const listValues = await getMany(kv, LIST_ENDPOINTS.map((endpoint) => `${LIST_PREFIX}${endpoint}`));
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
