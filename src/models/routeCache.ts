/**
 * Read-path route cache + request helpers (Phase 4).
 *
 * The read path must stay O(1) in CPU: no regex on model names, no body parse,
 * no network. It performs at most one KV read on a cache miss (none on a hit)
 * and reads the model name from a bounded head/tail window of the body.
 *
 *   getRoute(name)             one `model:route:<name>` read on miss
 *   routeCache                 60 s TTL per isolate, stale-while-revalidate,
 *                              15 s negative cache, de-duplicated by `pending`
 *   429 cooldown                per-target, `Retry-After` clamped to 5 s–10 min
 *   pickTarget()               drops cooled-down targets, applies the ctx
 *                              filter from `content-length`
 */

import {
  LIST_ENDPOINTS,
  LIST_PREFIX,
  ROUTE_PREFIX,
  routeTargetKind,
  type CompiledRoute,
  type ListEndpoint,
} from "./compile";
import type { DictKv } from "./dict";
import { CAPS, KIND } from "./types";
import { classifyModel } from "./classify";
import type { ModelCapabilities } from "@/config/modelRegistry";

export interface CachedRoute {
  route: CompiledRoute;
  expires: number;
}

export const ROUTE_TTL_MS = 60_000;
export const ROUTE_NEGATIVE_TTL_MS = 15_000;
export const LIST_TTL_MS = 60_000;

const ASSEMBLED_CACHE_ORIGIN = "https://cache.edgerouter.internal/v1/models/";

const routeCache = new Map<string, CachedRoute>();
const pending = new Map<string, Promise<CompiledRoute | null>>();
const listCache = new Map<ListEndpoint, { body: string; expires: number }>();
const listPending = new Map<ListEndpoint, Promise<string>>();
const assembledBodyCache = new Map<string, { body: string; expires: number }>();
const assembledBodyPending = new Map<string, Promise<string>>();
let membershipsCache: { value: Map<string, string[]>; expires: number } | null = null;
let membershipsPending: Promise<Map<string, string[]>> | null = null;

/** 429 cooldowns per target (`provider\u0000upstream`). */
const cooldowns = new Map<string, number>();

export function resetRouteCaches(): void {
  routeCache.clear();
  pending.clear();
  negativeMisses.clear();
  listCache.clear();
  listPending.clear();
  assembledBodyCache.clear();
  assembledBodyPending.clear();
  membershipsCache = null;
  membershipsPending = null;
  cooldowns.clear();
}

function getDefaultEdgeCache(): Cache | null {
  try {
    if (typeof caches !== "undefined" && caches && "default" in caches && caches.default) {
      return caches.default;
    }
  } catch {
    // Cache API unavailable (e.g. Node/Vitest)
  }
  return null;
}

function parseRoute(raw: string | null | undefined): CompiledRoute | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const route = parsed as CompiledRoute;
    if (typeof route.k !== "number" || !Array.isArray(route.t)) return null;
    return route;
  } catch {
    return null;
  }
}

/** Loads one route from KV; returns null when the name has no route. */
export async function fetchRoute(kv: DictKv | undefined, name: string): Promise<CompiledRoute | null> {
  if (!kv || !name) return null;
  const raw = await kv.get(`${ROUTE_PREFIX}${name}`);
  return parseRoute(raw);
}

/**
 * `getRoute(name)` with the isolate cache:
 *  - hit + fresh → return immediately (0 KV reads);
 *  - hit + stale → return the stale route and revalidate in the background;
 *  - miss → 1 KV read; a missing route is negatively cached for 15 s;
 *  - concurrent misses share one promise.
 *
 * `ctx.waitUntil` (when available) keeps the background refresh alive.
 */
export async function getRoute(
  kv: DictKv | undefined,
  name: string,
  ctx?: { waitUntil(p: Promise<unknown>): void },
  now: number = Date.now(),
): Promise<CompiledRoute | null> {
  if (!kv || !name) return null;
  const cached = routeCache.get(name);
  if (cached) {
    if (cached.expires > now) return cached.route;
    // Stale-while-revalidate: serve now, refresh off the hot path.
    const refresh = loadRoute(kv, name, now);
    if (ctx) ctx.waitUntil(refresh);
    else void refresh;
    return cached.route;
  }
  if (isNegativeCached(name, now)) return null;
  return loadRoute(kv, name, now);
}

function loadRoute(kv: DictKv, name: string, now: number): Promise<CompiledRoute | null> {
  const inFlight = pending.get(name);
  if (inFlight) return inFlight;
  const task = (async () => {
    try {
      const route = await fetchRoute(kv, name);
      if (route) routeCache.set(name, { route, expires: Date.now() + ROUTE_TTL_MS });
      else if (routeCache.has(name)) routeCache.delete(name);
      return route;
    } catch {
      return null;
    } finally {
      pending.delete(name);
    }
  })();
  pending.set(name, task);
  // A missing route: remember it for a short moment so a typo does not hammer KV.
  task.then((route) => {
    if (!route && now) negativeMisses.set(name, Date.now() + ROUTE_NEGATIVE_TTL_MS);
  }).catch(() => {});
  return task;
}

const negativeMisses = new Map<string, number>();

/** True when the name recently had no route (short negative cache). */
export function isNegativeCached(name: string, now: number = Date.now()): boolean {
  const until = negativeMisses.get(name);
  if (!until) return false;
  if (until <= now) {
    negativeMisses.delete(name);
    return false;
  }
  return true;
}

/**
 * `?kind=…` → list endpoints. Accepts one kind or a comma list
 * (`?kind=chat,decision`); `all` hides decision/rerank, as compiled. An unknown
 * value yields `null` (caller falls back to the legacy catalog).
 */
/**
 * Singular/plural and alternative API names for one list. `/v1/models?kind=`
 * is documented with the plural names (`embeddings`, `images`, …) while clients
 * commonly send the singular; both must return the same models.
 */
const KIND_ALIASES: Record<string, ListEndpoint> = {
  embedding: "embedding",
  embeddings: "embedding",
  embed: "embedding",
  image: "image",
  images: "image",
  stt: "stt",
  transcription: "stt",
  transcriptions: "stt",
  speech_to_text: "stt",
  tts: "tts",
  speech: "tts",
  text_to_speech: "tts",
  decision: "decision",
  decisions: "decision",
  rerank: "rerank",
  reranking: "rerank",
  chat: "chat",
  all: "all",
};

export function parseListKinds(raw: string | null | undefined): ListEndpoint[] | null {
  const value = (raw || "").trim().toLowerCase();
  if (!value || value === "all") return ["all"];
  const parts = value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return ["all"];
  const out: ListEndpoint[] = [];
  for (const part of parts) {
    const kind = (LIST_ENDPOINTS as readonly string[]).includes(part)
      ? (part as ListEndpoint)
      : KIND_ALIASES[part];
    if (!kind) return null;
    if (kind === "all") return ["all"];
    if (!out.includes(kind)) out.push(kind);
  }
  return out;
}

/** Single-kind helper kept for callers that only need one list. */
export function parseListKind(raw: string | null | undefined): ListEndpoint | null {
  const kinds = parseListKinds(raw);
  return kinds && kinds.length === 1 ? kinds[0] : kinds ? null : null;
}

/**
 * The `/v1/models` body: `{"object":"list","data":[<fragments>]}`.
 *
 * Cached for 60 s in the isolate (`assembledBodyCache`) and in Cloudflare Cache
 * API (`caches.default`) so repeated requests do 0 KV reads and 0 JSON work.
 */
export async function buildModelsBody(
  kv: DictKv | undefined,
  endpoint: ListEndpoint,
  ctx?: { waitUntil(p: Promise<unknown>): void },
  now: number = Date.now(),
): Promise<string> {
  if (!kv) return `{"object":"list","data":[]}`;
  const cacheKey = `${endpoint}`;
  const cached = assembledBodyCache.get(cacheKey);
  if (cached && cached.expires > now) return cached.body;

  const inFlight = assembledBodyPending.get(cacheKey);
  if (inFlight) return inFlight;

  const task = (async () => {
    try {
      const cacheUrl = `${ASSEMBLED_CACHE_ORIGIN}${endpoint}`;
      const edgeCache = getDefaultEdgeCache();
      if (edgeCache) {
        try {
          const hit = await edgeCache.match(new Request(cacheUrl));
          if (hit) {
            const text = await hit.text();
            if (text) {
              assembledBodyCache.set(cacheKey, { body: text, expires: Date.now() + LIST_TTL_MS });
              return text;
            }
          }
        } catch {
          // Cache API unavailable or errored; fall through to KV assembly
        }
      }

      const entries = await kindEntries(kv, endpoint, ctx, now);
      // Entries are model *objects* on the wire (the OpenAI contract); `kinds`
      // carries endpoint names, including every kind list the model appears in.
      const body =
        entries.length === 0
          ? `{"object":"list","data":[]}`
          : buildListBody(entries, await membershipsFor(kv, ctx, now));

      assembledBodyCache.set(cacheKey, { body, expires: Date.now() + LIST_TTL_MS });

      if (edgeCache) {
        try {
          const resp = new Response(body, {
            headers: {
              "Content-Type": "application/json",
              "Cache-Control": `public, max-age=${Math.floor(LIST_TTL_MS / 1000)}`,
            },
          });
          const putPromise = edgeCache.put(new Request(cacheUrl), resp).catch(() => {});
          if (ctx) ctx.waitUntil(putPromise);
          else await putPromise;
        } catch {
          // Ignore Cache API write errors
        }
      }

      return body;
    } finally {
      assembledBodyPending.delete(cacheKey);
    }
  })();

  assembledBodyPending.set(cacheKey, task);
  return task;
}

/**
 * Endpoint names for a `kind` bitmask, in API terms ("chat", "embeddings", …)
 * so a client can tell that a model answers several endpoints. A decision
 * model's native kind is decision alone: it answers `/v1/decisions`, not chat.
 * Only an explicit `chat|decision` override (a multi-kind model) reports both.
 */
export function kindsOf(bitmask: number): string[] {
  const out: string[] = [];
  if (bitmask & KIND.CHAT) out.push("chat");
  if (bitmask & KIND.EMBEDDING) out.push("embeddings");
  if (bitmask & KIND.IMAGE) out.push("images");
  if (bitmask & KIND.STT) out.push("transcriptions");
  if (bitmask & KIND.TTS) out.push("speech");
  if (bitmask & KIND.DECISION) out.push("decisions");
  if (bitmask & KIND.RERANK) out.push("rerank");
  if (bitmask & KIND.MODERATION) out.push("moderation");
  return out;
}

/** One stored fragment of a list, as `{id, fragment}`. */
interface CompiledEntry {
  id: string;
  fragment: string;
}

async function kindEntries(
  kv: DictKv | undefined,
  kind: ListEndpoint,
  ctx?: { waitUntil(p: Promise<unknown>): void },
  now: number = Date.now(),
): Promise<CompiledEntry[]> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await getModelList(kv, kind, ctx, now));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: CompiledEntry[] = [];
  for (const entry of parsed) {
    if (typeof entry !== "string") continue;
    const match = /"id":\s*"((?:[^"\\]|\\.)*)"/.exec(entry);
    let id = entry;
    if (match) {
      try {
        id = JSON.parse(`"${match[1]}"`) as string;
      } catch {
        id = match[1];
      }
    }
    out.push({ id, fragment: entry });
  }
  return out;
}

/** Every kind whose list is part of the store (`chat` is derived from `all`). */
const LIST_KINDS_WITH_LISTS: ListEndpoint[] = [
  "all",
  "chat",
  "embedding",
  "image",
  "stt",
  "tts",
  "decision",
  "rerank",
  "moderation",
];

/** The API name of a kind list ("embedding" list → "embeddings"). */
const LIST_KIND_NAME: Record<string, string> = {
  embedding: "embeddings",
  image: "images",
  stt: "transcriptions",
  tts: "speech",
  decision: "decisions",
  rerank: "rerank",
  moderation: "moderation",
};

/**
 * Which kind lists each model appears in, read from the compiled store itself
 * (`all` plus every per-kind list). Cached for 60 s per isolate so `/v1/models`
 * does not re-parse all 9 lists on every call.
 */
async function membershipsFor(
  kv: DictKv | undefined,
  ctx?: { waitUntil(p: Promise<unknown>): void },
  now: number = Date.now(),
): Promise<Map<string, string[]>> {
  if (!kv) return new Map();
  if (membershipsCache && membershipsCache.expires > now) return membershipsCache.value;
  if (membershipsPending) return membershipsPending;

  const task = (async () => {
    try {
      const perKind = await Promise.all(
        LIST_KINDS_WITH_LISTS.map(async (kind) => [kind, await kindEntries(kv, kind, ctx, now)] as const),
      );
      const out = new Map<string, string[]>();
      for (const [kind, entries] of perKind) {
        for (const { id } of entries) {
          const list = out.get(id);
          if (!list) out.set(id, [kind]);
          else if (!list.includes(kind)) list.push(kind);
          // `all` is a container, not a capability: membership in it says nothing
          // about which endpoints a model serves.
        }
      }
      membershipsCache = { value: out, expires: Date.now() + LIST_TTL_MS };
      return out;
    } finally {
      membershipsPending = null;
    }
  })();

  membershipsPending = task;
  return task;
}

/**
 * Single-pass fragment annotation: parses the stored JSON fragment ONCE, adds
 * `kinds`, `kind_bits`, and `capabilities`, and serializes ONCE.
 *
 * `kinds` is derived faithfully: from the model's OWN `kind` bitmask when the
 * fragment has one (a decision model is a decision model, not a chat model —
 * see the CLEF brief and P2-R1, where multi-kind means "chat bit plus another"),
 * and otherwise from the kind lists the store actually files it under. `all` and
 * `chat` are containers and never contribute — except for a fragment with NO
 * `kind` at all, whose only evidence is where the store filed it: a
 * label-less entry the store keeps in `chat` says `["chat"]`, never `[]`.
 */
function annotateFragment(fragment: string, memberOf: string[] | undefined): string {
  let value: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(fragment);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return fragment;
    value = parsed as Record<string, unknown>;
  } catch {
    return fragment;
  }
  const named = new Set<string>();
  const hasKind = typeof value.kind === "number" && value.kind !== 0;
  if (hasKind) {
    for (const k of kindsOf(value.kind as number)) named.add(k);
  }
  for (const kind of memberOf ?? []) {
    if (kind === "all") continue;
    // A fragment without its own kind: `chat` is the only container that is
    // also a list, so it is the only one that can speak for it.
    if (kind === "chat" && hasKind) continue;
    const name = LIST_KIND_NAME[kind] ?? (kind === "chat" ? "chat" : undefined);
    if (name) named.add(name);
  }
  if (named.size > 0) value.kinds = Array.from(named);
  // The raw bitmask: `kind` is what routes by (decision = 32, embedding = 2),
  // `kinds` names it, and `kind_bits & 1` is what "chat-capable" means.
  if (typeof value.kind === "number") value.kind_bits = value.kind;
  const id = typeof value.id === "string" ? value.id : "";
  const derived = capabilitiesFor(id);
  const own = (value.capabilities ?? {}) as Record<string, unknown>;
  value.capabilities = { ...derived, ...own };
  return JSON.stringify(value);
}

/**
 * `{"object":"list","data":[…]}` with **object** entries (the OpenAI models
 * contract) and each entry's `kinds` + `capabilities`.
 *
 * Each fragment is parsed and serialized once (single pass).
 */
function buildListBody(entries: CompiledEntry[], memberships: Map<string, string[]>): string {
  const data = entries.map(({ id, fragment }) => annotateFragment(fragment, memberships.get(id)));
  return `{"object":"list","data":[${data.join(",")}]}`;
}

/** Classified capabilities of a model id (memoised: the store is static). */
const capabilityCache = new Map<string, ModelCapabilities>();
function capabilitiesFor(id: string): ModelCapabilities {
  const cached = capabilityCache.get(id);
  if (cached) return cached;
  const meta = classifyModel({ name: id, providerIds: id.includes("/") ? [id.split("/")[0]] : [] });
  const capabilities: ModelCapabilities = {
    streaming: true,
    tools: (meta.caps & CAPS.TOOLS) !== 0,
    vision: (meta.caps & CAPS.VISION) !== 0,
  };
  if (capabilityCache.size > 5000) capabilityCache.clear();
  capabilityCache.set(id, capabilities);
  return capabilities;
}

/** Merged `/v1/models` body for one or more kinds (ids deduplicated). */
export async function buildModelsBodyForKinds(
  kv: DictKv | undefined,
  kinds: ListEndpoint[],
  ctx?: { waitUntil(p: Promise<unknown>): void },
  now: number = Date.now(),
): Promise<string> {
  if (kinds.length === 1) return buildModelsBody(kv, kinds[0], ctx, now);
  if (!kv) return `{"object":"list","data":[]}`;
  const cacheKey = kinds.slice().sort().join(",");
  const cached = assembledBodyCache.get(cacheKey);
  if (cached && cached.expires > now) return cached.body;

  const seen = new Map<string, string>();
  const freq = new Map<string, number>();
  // Frequency-ordered merge: a model present in every requested list comes
  // first, so the endpoint's per-list cap never keeps a shared model out.
  for (const kind of kinds) {
    for (const { id, fragment } of await kindEntries(kv, kind, ctx, now)) {
      seen.set(id, fragment);
      freq.set(id, (freq.get(id) ?? 0) + 1);
    }
  }
  const order = Array.from(seen.keys()).sort(
    (a, b) => (freq.get(b) ?? 0) - (freq.get(a) ?? 0) || a.localeCompare(b),
  );
  const memberships = await membershipsFor(kv, ctx, now);
  const body = buildListBody(order.map((id) => ({ id, fragment: seen.get(id)! })), memberships);
  assembledBodyCache.set(cacheKey, { body, expires: Date.now() + LIST_TTL_MS });
  return body;
}

// --- per-principal model lists (P1-R1) ---------------------------------------

/** One entry of a compiled route fragment (only the fields the filter reads). */
interface FragmentInfo {
  id: string;
  kind: number;
}

function parseFragment(frag: string): FragmentInfo | null {
  const idAt = frag.indexOf('"id":"');
  if (idAt < 0) return null;
  const from = idAt + 6;
  const idEnd = frag.indexOf('"', from);
  if (idEnd < 0) return null;
  const kindAt = frag.indexOf('"kind":');
  let kind = 0;
  if (kindAt >= 0) {
    const kindEnd = frag.indexOf(",", kindAt + 7);
    const parsed = Number(frag.slice(kindAt + 7, kindEnd < 0 ? frag.length : kindEnd).replace(/[}\s]/g, ""));
    if (Number.isFinite(parsed)) kind = parsed;
  }
  return { id: frag.slice(from, idEnd), kind };
}

/**
 * Splits a fragment id into the provider + upstream it resolves to, using the
 * pinned target order (a bare id maps to its first *allowed* target).
 */
function resolveFragmentTargets(
  id: string,
  pinned: Map<string, Array<[string, string]>>,
  allow: (provider: string, upstream: string) => boolean,
  pinnedProviders: Set<string> = new Set(),
): string | null {
  if (pinned.has(id) && !pinnedProviders.has(id)) {
    // A bare name: it resolves to its group's targets, so it is allowed when
    // ANY member is (the read path's pick then only dispatches allowed ones).
    for (const [provider, upstream] of pinned.get(id) || []) {
      if (allow(provider, upstream)) return provider;
    }
    return null;
  }
  const slash = id.indexOf("/");
  if (slash > 0) {
    // A pinned name (`provider/model`); ids with nested vendor segments use the
    // FIRST segment as the provider (`river/deepseek-ai/x`).
    const provider = id.slice(0, slash);
    const upstream = id.slice(slash + 1);
    return allow(provider, upstream) ? provider : null;
  }
  return null;
}

/**
 * Filters the `/v1/models` fragments (or whole `{"object":"list","data":[…]}`)
 * of a principal (P1-R1).
 *
 * The compiled lists contain every model plus one pinned `provider/model`
 * fragment per target, so a restricted key is served by: keeping only the
 * fragments that resolve to an allowed provider (allowlist + usable provider)
 * and, when the list answers for several providers under a bare name, exposing
 * only the pinned ids (a bare id would be ambiguous). Combos the key may use
 * are prepended, as the legacy catalog does.
 *
 * Pure (no I/O): the caller supplies `allow(provider, upstream)`.
 */
export function filterCompiledModelsForPrincipal(
  input: string,
  options: {
    allow: (provider: string, upstream: string) => boolean;
    /** Called for a combo id; true when the key may use it. */
    allowCombo?: (id: string) => boolean;
    /** Enabled combos, in list order. */
    combos?: Array<{ id: string; description?: string }>;
    /** Applied when restricted; true hides a bare id served by several providers. */
    restricted?: boolean;
  },
): string {
  const body = input.trim();
  // Accept either the stored array (`…model:list:*`) or an already built
  // `{"object":"list","data":[…]}` body.
  const isList = body.startsWith("{");
  let entries: unknown;
  try {
    entries = JSON.parse(body || "[]") as unknown;
  } catch {
    return input;
  }
  const fragments: unknown[] = isList
    ? Array.isArray((entries as { data?: unknown })?.data)
      ? ((entries as { data: unknown[] }).data as unknown[])
      : []
    : Array.isArray(entries)
      ? (entries as unknown[])
      : [];
  // The fragment text of an entry, whichever shape it arrived in: the stored
  // lists hold JSON *strings*, the wire body holds objects.
  const text = (entry: unknown): string => {
    if (typeof entry === "string") {
      if (entry.trim().startsWith("{")) return entry;
      try {
        const once: unknown = JSON.parse(entry);
        return typeof once === "string" ? once : JSON.stringify(once);
      } catch {
        return entry;
      }
    }
    return JSON.stringify(entry);
  };

  const infos: Array<{ frag: string; info: FragmentInfo }> = [];
  for (const entry of fragments) {
    const frag = text(entry);
    const info = parseFragment(frag);
    if (info) infos.push({ frag, info });
  }

  // provider/model for every pinned fragment. The upstream may itself contain
  // slashes (`river/deepseek-ai/x`), so its own last segment is the fallback.
  const pinned = new Map<string, Array<[string, string]>>();
  const pinnedProviders = new Set<string>();
  for (const { info } of infos) {
    const slash = info.id.indexOf("/");
    if (slash <= 0) continue;
    const provider = info.id.slice(0, slash);
    const upstream = info.id.slice(slash + 1);
    const lastSlash = info.id.lastIndexOf("/");
    const keys = new Set([upstream, info.id.slice(lastSlash + 1)]);
    for (const key of keys) {
      const list = pinned.get(key) || [];
      list.push([provider, upstream]);
      pinned.set(key, list);
    }
    pinnedProviders.add(provider);
  }

  const resolved = new Map<string, string | null>();
  const providersOf = new Map<string, Set<string>>();
  for (const { info } of infos) {
    const provider = resolveFragmentTargets(info.id, pinned, options.allow, pinnedProviders);
    resolved.set(info.id, provider);
    if (!provider) continue;
    const hasSlash = info.id.includes("/");
    const key = hasSlash ? info.id.slice(info.id.indexOf("/") + 1) : info.id;
    const set = providersOf.get(key) || new Set<string>();
    set.add(provider);
    providersOf.set(key, set);
  }

  // Each kept entry is returned in the shape it arrived in: an object stays an
  // object, a stored string stays a string. (Re-encoding every entry as a
  // string is what crashed strict clients and emptied restricted lists.)
  const kept = new Set<unknown>();
  for (const entry of fragments) {
    const frag = text(entry);
    const info = parseFragment(frag);
    // An unparseable fragment cannot be checked: only an unrestricted caller
    // sees it (fail closed for restricted keys).
    if (!info) {
      if (!options.restricted) kept.add(entry);
      continue;
    }
    if (!resolved.get(info.id)) continue;
    const hasSlash = info.id.includes("/");
    if (!hasSlash && options.restricted && (providersOf.get(info.id)?.size || 0) > 1) continue;
    kept.add(entry);
  }
  // Combos follow the same entry type as the list they are prepended to.
  const entryIsString = fragments.some((entry) => typeof entry === "string");
  const comboValues = (options.combos || [])
    .filter(({ id }) => !options.allowCombo || options.allowCombo(id))
    .map(({ id, description }) => {
      const combo = {
        id,
        object: "model",
        created: 1710000000,
        owned_by: "edgerouter-combos",
        ...(description ? { description } : {}),
      };
      return entryIsString ? JSON.stringify(combo) : combo;
    });
  const values = [...comboValues, ...fragments.filter((entry) => kept.has(entry))];
  // Always a list body (that is this function's output contract), with every
  // entry in the type it arrived in — never strings for a client that sent
  // objects.
  return JSON.stringify({ object: "list", data: values });
}

/** Returns the ready `/v1/models` body for an endpoint (60 s isolate cache). */
/**
 * Stored `model:list:*` values are JSON arrays of fragments. Older keys stored
 * the ready-made `{"object":"list","data":[…]}` body; both shapes must yield
 * the array text every reader expects.
 */
export function normalizeStoredList(raw: string | null | undefined): string {
  let body = typeof raw === "string" && raw.trim() ? raw.trim() : "[]";
  if (body.startsWith("{")) {
    try {
      const parsed = JSON.parse(body) as { data?: unknown };
      if (Array.isArray(parsed.data)) body = JSON.stringify(parsed.data);
      else body = "[]";
    } catch {
      body = "[]";
    }
  }
  return body;
}

export async function getModelList(
  kv: DictKv | undefined,
  endpoint: ListEndpoint,
  ctx?: { waitUntil(p: Promise<unknown>): void },
  now: number = Date.now(),
): Promise<string> {
  const cached = listCache.get(endpoint);
  if (cached && cached.expires > now) return cached.body;
  if (!kv) return "[]";
  const inFlight = listPending.get(endpoint);
  if (inFlight) return inFlight;
  const task = (async () => {
    try {
      let raw = await kv.get(`${LIST_PREFIX}${endpoint}`);
      if (raw === null && endpoint === "chat") {
        // `chat` is never written by a compile (write budget): it is derived
        // from the `all` list. Without this a `?kind=chat` request fell through
        // to the legacy catalog, which answers a different shape and set.
        const all = await kv.get(`${LIST_PREFIX}all`);
        if (all !== null) {
          const { deriveChatList } = await import("./compile");
          raw = deriveChatList(normalizeStoredList(all));
        }
      }
      const body = normalizeStoredList(raw);
      listCache.set(endpoint, { body, expires: Date.now() + LIST_TTL_MS });
      return body;
    } catch {
      return cached?.body || "[]";
    } finally {
      listPending.delete(endpoint);
    }
  })();
  listPending.set(endpoint, task);
  if (cached) {
    if (ctx) ctx.waitUntil(task);
    return cached.body;
  }
  return task;
}

// --- endpoint bitmask --------------------------------------------------------

/** Endpoint → `kind` bit. */
export const ENDPOINT_BIT: Record<string, number> = {
  "/v1/chat/completions": KIND.CHAT,
  "/v1/messages": KIND.CHAT,
  "/v1/responses": KIND.CHAT,
  "/v1/embeddings": KIND.EMBEDDING,
  "/v1/images/generations": KIND.IMAGE,
  "/v1/audio/transcriptions": KIND.STT,
  "/v1/audio/speech": KIND.TTS,
  "/v1/decisions": KIND.DECISION,
  "/v1/rerank": KIND.RERANK,
};

/** Normalizes a pathname (trailing slash, optional `/v1` prefix). */
export function normalizeEndpointPath(pathname: string): string {
  let path = pathname.replace(/\/+$/, "") || "/";
  if (!path.startsWith("/v1/")) path = `/v1${path.startsWith("/") ? path : `/${path}`}`;
  return path;
}

/** Endpoint bit for a pathname, or 0 when the endpoint is not classified. */
export function endpointBit(pathname: string): number {
  return ENDPOINT_BIT[normalizeEndpointPath(pathname)] || 0;
}

/** True when the route can serve the endpoint. */
export function routeSupportsEndpoint(route: CompiledRoute, pathname: string): boolean {
  const bit = endpointBit(pathname);
  if (bit === 0) return true;
  return (route.k & bit) !== 0;
}

// --- 429 cooldown -------------------------------------------------------------

const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = 10 * 60_000;

export function targetKey(provider: string, upstream: string): string {
  return `${provider}\u0000${upstream}`;
}

/** Marks a target as rate-limited for `retryAfterSec` (clamped 5 s–10 min). */
export function coolDown(provider: string, upstream: string, retryAfterSec?: number | null, now: number = Date.now()): void {
  const seconds = Number(retryAfterSec);
  const ms = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : RETRY_MIN_MS;
  cooldowns.set(targetKey(provider, upstream), now + Math.min(RETRY_MAX_MS, Math.max(RETRY_MIN_MS, ms)));
}

export function isCoolingDown(provider: string, upstream: string, now: number = Date.now()): boolean {
  const until = cooldowns.get(targetKey(provider, upstream));
  if (!until) return false;
  if (until <= now) {
    cooldowns.delete(targetKey(provider, upstream));
    return false;
  }
  return true;
}

/** Reads `Retry-After` (seconds or HTTP date) from a 429 response. */
export function retryAfterSeconds(headers: Headers, now: number = Date.now()): number | null {
  const raw = headers.get("retry-after");
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return seconds;
  const date = Date.parse(raw);
  return Number.isFinite(date) ? Math.max(0, (date - now) / 1000) : null;
}

// --- target selection ---------------------------------------------------------

/** Estimated prompt tokens from a request's `content-length` (≈ 3.5 bytes/token). */
export function estimateTokens(contentLength: number): number {
  if (!Number.isFinite(contentLength) || contentLength <= 0) return 0;
  return contentLength / 3.5;
}

export interface PickTargetOptions {
  /** `content-length` of the request (0 when unknown). */
  contentLength?: number;
  now?: number;
  /** Include targets whose ctx is too small anyway (last resort). */
  allowOverflow?: boolean;
  /**
   * Endpoint bit of the request (R6). Only targets whose own kind covers it
   * are eligible; 0 (or an unclassified target) keeps every target.
   */
  kind?: number;
}

/**
 * Chooses the targets to try, in order: keep only targets that can serve the
 * endpoint (R6), skip cooled-down ones, drop ones whose own ctx (R7) is
 * clearly too small for the request, and — if that removes everything — fall
 * back to the largest-context target instead of failing.
 */
export function pickTargets(route: CompiledRoute, options: PickTargetOptions = {}): Array<[string, string]> {
  const now = options.now ?? Date.now();
  const est = estimateTokens(options.contentLength || 0);
  const kind = options.kind ?? 0;
  const all = route.t
    .filter((target) => (kind === 0 ? true : (routeTargetKind(route, target) & kind) !== 0))
    .map((target) => [target[0], target[1]] as [string, string])
    .filter(([p, u]) => !isCoolingDown(p, u, now));
  if (all.length === 0) return [];
  if (est <= 0) return all;

  const fits = all.filter(([p, u]) => {
    const ctx = targetCtx(route, p, u);
    return ctx === 0 || ctx >= est * 1.05;
  });
  if (fits.length > 0) return fits;
  if (options.allowOverflow === false) return [];
  // Nothing fits on paper: use the largest known context (or the first target).
  return [[...all].sort((a, b) => targetCtx(route, b[0], b[1]) - targetCtx(route, a[0], a[1]))[0]];
}

/**
 * Context window of one target. R7: the route-level `x` is the smallest ctx of
 * the WHOLE group, so using it for every target made the filter all-or-nothing
 * (one small member dropped the large ones from the fallback too). A target's
 * own ctx comes from the optional 4th element of its `t` entry; legacy routes
 * (no per-target ctx) keep the route-level lower bound.
 */
function targetCtx(route: CompiledRoute, provider: string, upstream: string): number {
  for (const target of route.t) {
    if (target[0] !== provider || target[1] !== upstream) continue;
    const own = (target as [string, string, number?, number?])[3];
    // An explicit per-target ctx (even 0 = unknown) wins over the group-wide
    // lower bound: the group bound would be the SMALLEST member's ctx, which is
    // exactly the all-or-nothing behaviour R7 removes.
    if (typeof own === "number") return own > 0 ? own : 0;
    break;
  }
  return route.x || 0;
}

// --- model name without parsing the body ---------------------------------------

const KEY_MODEL = '"model"';
const MODEL_KEY_BYTES = new Uint8Array([0x22, 0x6d, 0x6f, 0x64, 0x65, 0x6c, 0x22]); // '"model"'

function indexOfBytes(haystack: Uint8Array, needle: Uint8Array): number {
  const limit = haystack.byteLength - needle.byteLength;
  outer: for (let i = 0; i <= limit; i++) {
    if (haystack[i] !== needle[0]) continue;
    for (let j = 1; j < needle.byteLength; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

/** True when `chunk` or the boundary across `prevTail + chunk` contains `"model"` bytes. */
function chunkHasModelKey(prevTail: Uint8Array | null, chunk: Uint8Array): boolean {
  if (indexOfBytes(chunk, MODEL_KEY_BYTES) >= 0) return true;
  if (!prevTail || prevTail.byteLength === 0) return false;
  const take = Math.min(MODEL_KEY_BYTES.byteLength - 1, chunk.byteLength);
  const bridge = new Uint8Array(prevTail.byteLength + take);
  bridge.set(prevTail, 0);
  bridge.set(chunk.subarray(0, take), prevTail.byteLength);
  return indexOfBytes(bridge, MODEL_KEY_BYTES) >= 0;
}

function updateBoundaryTail(prevTail: Uint8Array | null, chunk: Uint8Array): Uint8Array {
  const keep = MODEL_KEY_BYTES.byteLength - 1;
  if (chunk.byteLength >= keep) return chunk.subarray(chunk.byteLength - keep);
  if (!prevTail || prevTail.byteLength === 0) return chunk;
  const combined = new Uint8Array(prevTail.byteLength + chunk.byteLength);
  combined.set(prevTail, 0);
  combined.set(chunk, prevTail.byteLength);
  return combined.byteLength > keep ? combined.subarray(combined.byteLength - keep) : combined;
}

/** Extracts at most the last `limit` bytes from `chunks` as a seed for tail scanning. */
function tailSeedFromChunks(chunks: Uint8Array[], limit: number): { seed: Uint8Array[]; bytes: number } {
  const seed: Uint8Array[] = [];
  let bytes = 0;
  for (let i = chunks.length - 1; i >= 0 && bytes < limit; i--) {
    const chunk = chunks[i];
    const remaining = limit - bytes;
    if (chunk.byteLength <= remaining) {
      seed.unshift(chunk);
      bytes += chunk.byteLength;
    } else {
      seed.unshift(chunk.subarray(chunk.byteLength - remaining));
      bytes += remaining;
    }
  }
  return { seed, bytes };
}

/**
 * Extracts the top-level `"model"` value from a bounded head window and, when
 * absent, from a tail window of the body — without `JSON.parse` of the payload.
 *
 * Returns `{ model, body }` where `body` is a stream that yields the whole
 * payload (the bytes the peek consumed, then the rest of `request.body`): the
 * caller must forward `body`, not the original request.
 *
 * `cancelAfterPeek` is opt-in: set it only when the caller never forwards the
 * body (chat planning peeks a `clone()` and keeps the original), so the peek
 * can cancel the rest instead of reading it to EOF. When `"model"` is found in
 * the head and `cancelAfterPeek` is not set, `body` lazily streams the buffered
 * head chunks followed directly by the remaining bytes from `reader` (zero
 * full-body buffering in RAM).
 */
export async function peekModelName(
  request: Request,
  options: { headBytes?: number; tailBytes?: number; cancelAfterPeek?: boolean } = {},
): Promise<{ model: string | null; body: ReadableStream<Uint8Array> | null }> {
  // 64 KB matches `src/routing/largeBody.ts`: a long `tools` array at the start
  // of the JSON must not push the `"model"` key past the head window.
  const headLimit = options.headBytes ?? 64 * 1024;
  const tailLimit = options.tailBytes ?? 4 * 1024;
  const reader = request.body?.getReader();
  if (!reader) return { model: null, body: null };

  const chunks: Uint8Array[] = [];
  let buffered = 0;
  let found: string | null = null;
  let eof = false;
  let prevTail: Uint8Array | null = null;
  let awaitingValue = false;
  let scannedCurrent = false;

  // Drain the head window (≤ 64 KB) looking for `"model"`. Only decode & scan
  // when a chunk (or chunk boundary) contains `"model"` bytes, when completing
  // an incomplete top-level `"model"` value, or once `buffered >= headLimit`.
  while (buffered < headLimit && !found) {
    const { done, value } = await reader.read();
    if (done) {
      eof = true;
      break;
    }
    if (!value?.byteLength) continue;
    const hitBytes = awaitingValue || chunkHasModelKey(prevTail, value);
    prevTail = updateBoundaryTail(prevTail, value);
    chunks.push(value);
    buffered += value.byteLength;
    scannedCurrent = false;

    if (hitBytes || buffered >= headLimit) {
      const scan = scanModel(new TextDecoder().decode(concat(chunks)));
      scannedCurrent = true;
      if (scan.kind === "found") {
        found = scan.value;
      } else {
        awaitingValue = scan.kind === "incomplete" && scan.awaitingValue === true;
      }
    }
  }

  if (!found && !scannedCurrent && chunks.length > 0) {
    // Final head scan when EOF arrived below `headLimit` without triggering above.
    const scan = scanModel(new TextDecoder().decode(concat(chunks)));
    if (scan.kind === "found") found = scan.value;
  }

  if (found) {
    // Only the chat plan opts in: it never forwards this body, so the `tee()`
    // side of `request.clone()` must stop buffering the payload.
    const stop = options.cancelAfterPeek === true;
    if (stop) {
      cancelReader(reader);
      return { model: found, body: replay(chunks, true) };
    }
    if (eof) {
      stopReader(reader);
      return { model: found, body: replay(chunks, false) };
    }
    // Lazy streaming replay: yield buffered head chunks first, then pull
    // remaining chunks directly from `reader` without buffering the whole body.
    return { model: found, body: replayWithReader(chunks, reader) };
  }

  if (eof) {
    cancelReader(reader);
    return { model: null, body: null };
  }

  // The name sits after the head window. `chunks` already holds the head; the
  // rest is streamed into `rest` while only the bounded tail window is kept for
  // scanning. Seed `tail` with the trailing bytes of `chunks` so a `"model"`
  // key straddling the head boundary is never lost.
  const cut = options.cancelAfterPeek === true;
  const rest: Uint8Array[] = [];
  const { seed: tail, bytes: seedBytes } = tailSeedFromChunks(chunks, tailLimit);
  let tailBytes = seedBytes;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value?.byteLength) continue;
    if (!cut) rest.push(value);
    tail.push(value);
    tailBytes += value.byteLength;
    while (tail.length > 1 && tailBytes - tail[0].byteLength >= tailLimit) {
      tailBytes -= tail.shift()!.byteLength;
    }
  }
  stopReader(reader);
  // Scan ONLY the bounded tail window (which may start mid-string/mid-structure);
  // never splice the 64 KB head onto `tail` because dropped middle bytes break depth.
  const tailScan = scanModelWindow(new TextDecoder().decode(concat(tail)));
  const model = tailScan.kind === "found" ? tailScan.value : null;
  if (!model) {
    try {
      await reader.cancel();
    } catch {
      // already released / errored
    }
    return { model: null, body: null };
  }
  if (cut) return { model, body: replay(chunks, true) };
  // Non-chat endpoints forward the whole payload: the rest is already read.
  return { model, body: replay([...chunks, ...rest], false) };
}

/**
 * Finds the top-level `"model"` value in a JSON text without parsing it.
 *
 * A depth-tracking scanner: strings are skipped (so `"model"` inside message
 * content or a nested object is ignored), and the key is only accepted at
 * depth 1 (a direct member of the root object). If the window ends before the
 * value is complete it returns "incomplete" so the caller reads more.
 */
export function readModelValue(text: string): string | null {
  const scan = scanModel(text);
  return scan.kind === "found" ? scan.value : null;
}

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const OPEN_BRACE = 0x7b;
const CLOSE_BRACE = 0x7d;
const OPEN_BRACKET = 0x5b;
const CLOSE_BRACKET = 0x5d;
const COLON = 0x3a;

export type ModelScan =
  | { kind: "found"; value: string; span: { valueStart: number; valueEnd: number } }
  | { kind: "incomplete"; awaitingValue?: boolean }
  | { kind: "none" };

/** Depth-aware scan for a top-level `"model"` string value. */
export function scanModel(text: string): ModelScan {
  let depth = 0;
  let inString = false;
  let escape = false;
  let keyStart = -1;
  let i = 0;

  while (i < text.length) {
    const ch = text[i];
    if (inString) {
      if (escape) {
        escape = false;
      } else if (ch === "\\") {
        escape = true;
      } else if (ch === "\"") {
        inString = false;
        if (keyStart >= 0 && depth === 1 && i - keyStart === 5 && text.startsWith("model", keyStart)) {
          // After the key: `:` then a string value.
          let cursor = i + 1;
          while (cursor < text.length && /\s/.test(text[cursor])) cursor++;
          if (cursor >= text.length) return { kind: "incomplete", awaitingValue: true };
          if (text[cursor] !== ":") {
            keyStart = -1;
            i++;
            continue;
          }
          cursor++;
          while (cursor < text.length && /\s/.test(text[cursor])) cursor++;
          if (cursor >= text.length) return { kind: "incomplete", awaitingValue: true };
          if (text[cursor] !== "\"") {
            keyStart = -1;
            i++;
            continue;
          }
          // Read the escaped string body.
          let j = cursor + 1;
          let out = "";
          while (j < text.length) {
            const valueCh = text[j];
            if (valueCh === "\\") {
              out += valueCh + (text[j + 1] ?? "");
              j += 2;
              continue;
            }
            if (valueCh === "\"") {
              // `span` is relative to `text` (valueStart/End exclude the quotes).
              const span = { valueStart: cursor + 1, valueEnd: j };
              try {
                return { kind: "found", value: JSON.parse(`"${out}"`) as string, span };
              } catch {
                return { kind: "found", value: out, span };
              }
            }
            out += valueCh;
            j++;
          }
          return { kind: "incomplete", awaitingValue: true };
        }
        keyStart = -1;
      }
      i++;
      continue;
    }
    if (ch === "\"") {
      inString = true;
      keyStart = i + 1;
    } else if (ch === "{" || ch === "[") {
      depth++;
    } else if (ch === "}" || ch === "]") {
      depth--;
    }
    i++;
  }
  // An unterminated string at the window edge is "read more" only when this
  // text IS the payload; a scanner window retries from the key itself.
  return inString ? { kind: "none" } : { kind: "incomplete" };
}

/**
 * Scans a text WINDOW that may start in the middle of a payload (e.g. the tail
 * of a large request body). When `text` is a complete root JSON object, depth
 * tracking from offset 0 (`scanModel`) is exact. Otherwise the window started
 * mid-string or mid-structure, so each `"model"` key candidate is checked
 * directly and its nesting depth is verified from the closing braces/brackets
 * remaining to the end of the body (`tailDepthFromEnd === 1` for a top-level
 * member).
 */
export function scanModelWindow(text: string): ModelScan {
  // Complete balanced root object: depth from offset 0 is authoritative.
  if (isBalancedRoot(text)) return scanModel(text);

  let topLevel: Extract<ModelScan, { kind: "found" }> | null = null;
  let fallback: Extract<ModelScan, { kind: "found" }> | null = null;
  let from = 0;
  while (true) {
    const key = text.indexOf(KEY_MODEL, from);
    if (key < 0) break;
    from = key + KEY_MODEL.length;
    if (key > 0 && text[key - 1] === "\\") continue;
    // Must be an object member key (`{ "model": ...` or `, "model": ...`),
    // or sit at the very start of the window.
    let before = key - 1;
    while (before >= 0 && /\s/.test(text[before])) before--;
    if (before >= 0 && text[before] !== "," && text[before] !== "{") continue;

    let cursor = key + KEY_MODEL.length;
    while (cursor < text.length && /\s/.test(text[cursor])) cursor++;
    if (text[cursor] !== ":") continue;
    cursor++;
    while (cursor < text.length && /\s/.test(text[cursor])) cursor++;
    if (text[cursor] !== "\"") continue;
    const end = stringEndFrom(text, cursor);
    if (end < 0) return { kind: "incomplete" };
    let value: string;
    try {
      value = JSON.parse(text.slice(cursor, end + 1)) as string;
    } catch {
      value = text.slice(cursor + 1, end);
    }
    const candidate: Extract<ModelScan, { kind: "found" }> = {
      kind: "found",
      value,
      span: { valueStart: cursor + 1, valueEnd: end },
    };
    // At EOF of a JSON root object, a top-level member has net (closes - opens) === 1
    // remaining after its value; nested members have > 1.
    const remainingDepth = tailDepthFromEnd(text, end + 1);
    if (remainingDepth === 1) {
      topLevel = candidate;
      break;
    }
    if (remainingDepth <= 0 && !fallback) {
      fallback = candidate;
    }
  }
  return topLevel ?? fallback ?? { kind: "none" };
}

/** True when `text` is a complete, balanced root JSON object starting with `{`. */
function isBalancedRoot(text: string): boolean {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith("{")) return false;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inString) {
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") inString = true;
    else if (ch === "{" || ch === "[") depth++;
    else if (ch === "}" || ch === "]") {
      depth--;
      if (depth < 0) return false;
    }
  }
  return !inString && depth === 0;
}

/** Net `(closes - opens)` of braces/brackets outside strings from `from` to end of `text`. */
function tailDepthFromEnd(text: string, from: number): number {
  let netCloses = 0;
  let inString = false;
  let escape = false;
  for (let i = from; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") inString = true;
    else if (ch === "}" || ch === "]") netCloses++;
    else if (ch === "{" || ch === "[") netCloses--;
  }
  return netCloses;
}

/** End index of the string whose opening quote is at `start` (-1 when cut). */
function stringEndFrom(text: string, start: number): number {
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === "\\") {
      i += 2;
      continue;
    }
    if (text[i] === "\"") return i;
    i++;
  }
  return -1;
}

/** Readers the peek drained to EOF or cancelled. */
const peekedReaders = new WeakSet<ReadableStreamDefaultReader<Uint8Array>>();

/** Releases the reader's lock (a drained or cancelled stream). */
function stopReader(reader: ReadableStreamDefaultReader<Uint8Array>) {
  peekedReaders.add(reader);
  try {
    reader.releaseLock();
  } catch {
    // already released
  }
}

/** Releases the reader's lock and cancels the stream (flushes a `tee()` side). */
function cancelReader(reader: ReadableStreamDefaultReader<Uint8Array>) {
  stopReader(reader);
  void reader.cancel().catch(() => {});
}

/**
 * A body made of the chunks the peek already read. With `cut` the peek stopped
 * early (chat, which never forwards the body): the stream errors instead of
 * ending silently, so a truncated payload is never forwarded as if it were
 * whole.
 */
function replay(chunks: Uint8Array[], cut = false): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index++]);
        return;
      }
      if (cut) {
        controller.error(new Error("peek_body_truncated"));
        return;
      }
      controller.close();
    },
  });
}

/**
 * Lazy streaming replay: yields already-buffered head `chunks` first, then
 * pulls directly from `reader` on demand (zero full-body buffering in RAM).
 */
function replayWithReader(
  chunks: Uint8Array[],
  reader: ReadableStreamDefaultReader<Uint8Array>,
): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index++]);
        return;
      }
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            stopReader(reader);
            controller.close();
            return;
          }
          if (value?.byteLength) {
            controller.enqueue(value);
            return;
          }
        }
      } catch (err) {
        stopReader(reader);
        controller.error(err);
      }
    },
    async cancel(reason) {
      peekedReaders.add(reader);
      try {
        await reader.cancel(reason);
      } catch {
        // already cancelled/closed
      }
      try {
        reader.releaseLock();
      } catch {
        // already released
      }
    },
  });
}

/** Extracts the `model` from a multipart body window (`name="model"`). */
export function readMultipartModel(text: string): string | null {
  const match = /name="model"\s*(?:\r\n[^\r\n]*)*\r\n\r\n([^\r\n]+)/i.exec(text);
  return match ? match[1].trim() : null;
}

function concat(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 1) return chunks[0];
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
