/**
 * Dictionary operations for models.dev (Phase 2).
 *
 * Storage decision (approved): KV `OMNI_KEYS`, no D1, no extra Durable Object.
 *
 *  - `model:meta`        JSON map `canon → [kind, caps, ctx, src, v]` (one read
 *                        per write-path call; a few thousand models ≈ 30–50 KB)
 *  - `dict:state`        `lastDictAttempt` / `lastDictStatus` / `lastDictFetch`
 *  - target entries      never stored, they live in `model:meta`
 *
 * models.dev has two files: `api.json` (6.7 MB, metadata repeated per provider)
 * and `models.json` (569 KB, keyed by `vendor/model`). Only `models.json` is
 * used, and it is never `JSON.parse`d as a whole (measured ≈ 4.2 ms on V8,
 * above the 4 ms budget): the wanted keys are located with `indexOf` and only
 * the surrounding object is parsed.
 *
 * Every entry point takes a KV-like object so the module is testable without
 * a Worker runtime.
 */

import {
  KIND,
  toTuple,
  type DictEntry,
  type MetaTuple,
  type ModelMeta,
} from "./types";
import { canonicalId } from "./normalize";

export const DICT_URL = "https://models.dev/models.json";
export const DICT_META_KEY = "model:meta";
export const DICT_STATE_KEY = "dict:state";
/** Re-attempt a failed or stale dictionary fetch after this long. */
export const DICT_COOLDOWN_MS = 24 * 60 * 60 * 1000;
/** TTL for caching the fetched models.dev payload in Cloudflare Cache API (24 h). */
export const DICT_CACHE_TTL_SECONDS = 24 * 60 * 60;
/** Maximum models resolved per dictionary attempt (approved; 5 keeps even an
 * all-miss attempt under ~2.5 ms of CPU). */
export const DICT_MAX_TARGETS = 5;

export type DictStatus = "ok" | "running" | "error";

export interface DictState {
  lastDictAttempt?: number;
  lastDictStatus?: DictStatus;
  lastDictFetch?: number;
  lastDictError?: string;
}

/**
 * The subset of `KVNamespace` this module needs. `get` is declared once with
 * both call shapes: real KV resolves the overloads, mocks only need a function
 * that accepts a key or a key list.
 */
export interface DictKv {
  get(key: string): Promise<string | null>;
  get(keys: string[]): Promise<Map<string, string | null>>;
  get(keys: string[], type: "text"): Promise<Map<string, string | null>>;
  put(key: string, value: string): Promise<void>;
  /** Optional batched write (e.g. D1 `db.batch()`), falling back to `put()`. */
  putMany?(entries: Array<[string, string]>): Promise<void>;
}

export type MetaMap = Record<string, MetaTuple>;

/**
 * Reads the whole `model:meta` map (1 read).
 *
 * A malformed value must never look like "no models": recompiling from an empty
 * map rewrites every entry (and, for a model with the same canonical id, could
 * reset an override). It raises instead so the caller skips the write cycle.
 */
export async function readMetaMap(kv: DictKv): Promise<MetaMap> {
  const raw = await kv.get(DICT_META_KEY);
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("model:meta is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("model:meta is not an object map");
  }
  return parsed as MetaMap;
}

/** Safe variant: `null` when the stored meta is corrupt (never an empty map). */
export async function readMetaMapSafe(kv: DictKv): Promise<MetaMap | null> {
  try {
    return await readMetaMap(kv);
  } catch {
    return null;
  }
}

/** Rewrites the whole map (1 write). Only call when something changed. */
export async function writeMetaMap(kv: DictKv, map: MetaMap): Promise<void> {
  await kv.put(DICT_META_KEY, JSON.stringify(map));
}

/** Applies patches to the map and persists only when at least one differs. */
export async function patchMetaMap(
  kv: DictKv,
  patches: Record<string, MetaTuple>,
): Promise<number> {
  if (Object.keys(patches).length === 0) return 0;
  const map = await readMetaMap(kv);
  let changed = 0;
  for (const [canon, tuple] of Object.entries(patches)) {
    const existing = map[canon];
    if (existing && existing.join(",") === tuple.join(",")) continue;
    map[canon] = tuple;
    changed++;
  }
  if (changed > 0) await writeMetaMap(kv, map);
  return changed;
}

export async function readDictState(kv: DictKv): Promise<DictState> {
  try {
    const raw = await kv.get(DICT_STATE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as DictState) : {};
  } catch {
    return {};
  }
}

export async function writeDictState(kv: DictKv, state: DictState): Promise<void> {
  await kv.put(DICT_STATE_KEY, JSON.stringify(state));
}

/**
 * True when a fetch may be attempted: no recent attempt, or the admin forced it.
 * A `running` state older than the cooldown also counts as expired so a crashed
 * attempt cannot block the dictionary forever.
 */
export function canAttemptFetch(state: DictState, now = Date.now(), force = false): boolean {
  if (force) return true;
  const last = state.lastDictAttempt || 0;
  return !last || now - last >= DICT_COOLDOWN_MS;
}

/** Canonical lookup keys models.dev may use for a name (`vendor/model` forms). */
export function dictLookupKeys(raw: string, providerIds: string[] = []): string[] {
  const canon = canonicalId(raw, providerIds);
  if (!canon) return [];
  const keys = new Set<string>([canon]);
  // models.dev keys are `vendor/model`. The vendor is not part of the identity,
  // so a vendor-qualified key matches when its model part equals the canonical
  // id (`openai/whisper-large-v3` for `whisper-large-v3`). The vendor is tried
  // as-is for the caller's raw name, and as common model owners for the short
  // name (bounded so a lookup stays a handful of indexOf calls).
  const trimmed = (raw || "").trim().toLowerCase();
  const slash = trimmed.indexOf("/");
  // At most two lookups per model (approved): the caller's own `vendor/canon`
  // (when the name carries one) and the bare canonical id. A bare name has no
  // known vendor, so only the canonical id is searched — a wrong guess costs a
  // full 569 KB scan.
  if (slash > 0) keys.add(`${trimmed.slice(0, slash)}/${canon}`);
  return Array.from(keys).slice(0, 2);
}

/**
 * Finds every top-level `"<key>"` (or `"<any-vendor>/<key>"` when `key` has no
 * slash) occurrence in a JSON text and returns the object that starts right
 * after the key. Only the matched slice is parsed.
 *
 * Options:
 *  - `maxCandidates`: stop after this many matches (bounds the CPU on a
 *    pathological name that appears in many descriptions).
 */
export function extractObjectsByKey(
  text: string,
  keys: string[],
  maxCandidates = 50,
): Array<{ key: string; object: string }> {
  const out: Array<{ key: string; object: string }> = [];
  if (!text || keys.length === 0) return out;
  let found = 0;

  const tryExtractAfterKey = (keyStart: number, keyEnd: number, matchedKey: string): boolean => {
    // Must be an object member key: `{"<key>":{…}` or `,"<key>":{…`.
    let before = keyStart - 1;
    while (before >= 0 && /\s/.test(text[before])) before--;
    if (before >= 0 && text[before] !== "{" && text[before] !== ",") return false;

    let colon = keyEnd;
    while (colon < text.length && /\s/.test(text[colon])) colon++;
    if (text[colon] !== ":") return false;
    let start = colon + 1;
    while (start < text.length && /\s/.test(text[start])) start++;
    // Only object values are interesting; strings/numbers cannot describe a model.
    if (text[start] !== "{") return false;

    const end = matchObjectEnd(text, start);
    if (end < 0) return false;
    out.push({ key: matchedKey, object: text.slice(start, end + 1) });
    found++;
    return true;
  };

  for (const key of keys) {
    if (!key || found >= maxCandidates) continue;

    // 1. Exact `"<key>"` match.
    const exactNeedle = `"${key}"`;
    let matchedExact = false;
    let from = 0;
    while (found < maxCandidates) {
      const at = text.indexOf(exactNeedle, from);
      if (at < 0) break;
      from = at + exactNeedle.length;
      if (tryExtractAfterKey(at, from, key)) {
        matchedExact = true;
        break;
      }
    }

    // 2. For bare model names (no `/`), also match `"<vendor>/<key>"` so
    // `gemini-2.5-pro` matches `"google/gemini-2.5-pro"` and
    // `minimaxai/minimax-m3.1-flash` (whose canonical bare name is
    // `minimax-m3.1-flash`) matches `"minimax/minimax-m3.1-flash"`.
    if (!matchedExact && !key.includes("/") && found < maxCandidates) {
      const suffixNeedle = `/${key}"`;
      let sFrom = 0;
      while (found < maxCandidates) {
        const at = text.indexOf(suffixNeedle, sFrom);
        if (at < 0) break;
        sFrom = at + suffixNeedle.length;

        // Walk back across the vendor prefix to the opening quote (bounded).
        let q = at - 1;
        const limit = Math.max(0, at - 64);
        while (q >= limit && /[a-zA-Z0-9._@-]/.test(text[q])) q--;
        if (q < 0 || text[q] !== '"' || q === at - 1) continue;

        const fullKey = text.slice(q + 1, sFrom - 1);
        if (tryExtractAfterKey(q, sFrom, fullKey)) {
          break;
        }
      }
    }
  }
  return out;
}

/**
 * Extracts several entries from one already-fetched body.
 *
 * Cost note (measured on the real 569 KB models.dev payload): each searched key
 * is one `indexOf` over the text, ≈ 0.45 ms per 1 KB key on V8 — a handful of
 * keys is cheap, but a long list of misses is not. Keys are therefore
 * de-duplicated and capped (`maxKeys`), and the caller batches the lookups.
 */
export function extractManyByKeys(
  text: string,
  keys: string[],
  maxKeys = 12,
): Array<{ key: string; object: string }> {
  const unique = Array.from(new Set(keys.filter(Boolean))).slice(0, maxKeys);
  return extractObjectsByKey(text, unique, Math.max(4, unique.length));
}

/** Index of the closing brace matching the `{` at `start`, or -1. */
export function matchObjectEnd(text: string, start: number): number {
  if (text[start] !== "{") return -1;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

interface RawModelsDevEntry {
  id?: string;
  tool_call?: boolean;
  reasoning?: boolean;
  modalities?: { input?: string[]; output?: string[] };
  limit?: { context?: number; output?: number };
}

/**
 * Converts a models.dev entry to our compact `DictEntry`.
 *
 * `structured_output` does not exist in models.dev (0/680), so bit 16 is never
 * produced here. Embedding and rerank share the same modalities/limits in
 * models.dev, so they cannot be told apart: the name regex decides those.
 */
export function toDictEntry(raw: RawModelsDevEntry): DictEntry {
  const ctx = Number(raw?.limit?.context);
  const toolCall = raw?.tool_call === true;
  const reasoning = raw?.reasoning === true;
  const inputModalities = Array.isArray(raw?.modalities?.input) ? raw!.modalities!.input! : [];
  const outputs = Array.isArray(raw?.modalities?.output) ? raw!.modalities!.output! : [];
  const outputLimit = Number(raw?.limit?.output);

  let nonChatKind: number | undefined;
  if (outputs.length > 0 && outputs.every((o) => o === "audio")) nonChatKind = KIND.TTS;
  else if (outputs.length > 0 && outputs.every((o) => o === "image")) nonChatKind = KIND.IMAGE;
  else if (outputLimit === 0) nonChatKind = KIND.NONE;

  return {
    ctx: Number.isFinite(ctx) && ctx > 0 ? ctx : 0,
    toolCall,
    reasoning,
    inputModalities,
    ...(nonChatKind !== undefined ? { nonChatKind } : {}),
  };
}

/** Parses the objects found for one canonical id into a single `DictEntry`. */
export function dictEntryFromText(text: string, raw: string, providerIds: string[] = []): DictEntry | undefined {
  const canon = canonicalId(raw, providerIds);
  if (!canon) return undefined;
  const candidates = extractObjectsByKey(text, dictLookupKeys(raw, providerIds), 8);
  let best: DictEntry | undefined;
  for (const candidate of candidates) {
    let parsed: RawModelsDevEntry;
    try {
      parsed = JSON.parse(candidate.object) as RawModelsDevEntry;
    } catch {
      continue;
    }
    const entry = toDictEntry(parsed);
    // Prefer the entry with a real context window; otherwise keep the first.
    if (!best || (best.ctx === 0 && entry.ctx > 0)) best = entry;
  }
  return best;
}

export interface DictFetchResult {
  attempted: boolean;
  skippedReason?: "cooldown" | "no-targets" | "no-kv";
  status: DictStatus;
  resolved: number;
  unknown: string[];
  error?: string;
  /** Canonical ids found in the dictionary. */
  validated?: string[];
  /** Canonical ids still missing from the dictionary (after this attempt). */
  pending?: string[];
}

export interface ResolveDictOptions {
  /** Whether any dictionary lookup is missing for these models. */
  unknownModels: string[];
  providerIds?: string[];
  force?: boolean;
  now?: number;
  /** Injectable for tests; defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
  /** Swallow fetch errors (never throws) unless set. */
  strict?: boolean;
}

function getDefaultEdgeCache(): Cache | null {
  try {
    if (typeof caches !== "undefined" && caches && "default" in caches && caches.default) {
      return caches.default;
    }
  } catch {
    // Cache API unavailable (e.g. Node/Vitest environment)
  }
  return null;
}

async function readCachedDictBody(): Promise<string | null> {
  const edgeCache = getDefaultEdgeCache();
  if (!edgeCache) return null;
  try {
    const hit = await edgeCache.match(new Request(DICT_URL));
    if (!hit) return null;
    const text = await hit.text();
    return text.includes("{") ? text : null;
  } catch {
    return null;
  }
}

async function writeCachedDictBody(text: string): Promise<void> {
  const edgeCache = getDefaultEdgeCache();
  if (!edgeCache) return;
  try {
    await edgeCache.put(
      new Request(DICT_URL),
      new Response(text, {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": `public, max-age=${DICT_CACHE_TTL_SECONDS}`,
        },
      }),
    );
  } catch {
    // Ignore Cache API write errors
  }
}

function extractEntriesFromBody(
  text: string,
  unknown: string[],
  providerIds?: string[],
): { entries: Record<string, DictEntry>; validated: string[]; pending: string[] } {
  const entries: Record<string, DictEntry> = {};
  // Validation is separate from the stored entry: the write path may retry the
  // same canonical id for several providers, and a canon that has no context
  // window here is worth one more lookup when a provider reports it itself.
  const validated = new Set<string>();
  const pending = new Set<string>();
  for (const model of unknown) {
    const entry = dictEntryFromText(text, model, providerIds);
    const canon = canonicalId(model, providerIds);
    if (entry) {
      if (canon) entries[canon] = entry;
      if (canon) validated.add(canon);
    } else if (canon) {
      pending.add(canon);
    }
  }
  return { entries, validated: Array.from(validated), pending: Array.from(pending) };
}

/**
 * Lazily resolves unknown models from models.dev.
 *
 * Only the write path calls this. Behaviour:
 *  - checks the colo Cache API (`caches.default`, 24 h TTL) first so repeated
 *    sync batches resolve in <1 ms with 0 external fetches and 0 KV writes;
 *  - on a Cache API miss, cooldown is checked against `lastDictAttempt`, which
 *    is written **before** the network call, so a crash or a failing endpoint
 *    cannot loop;
 *  - at most `DICT_MAX_TARGETS` models per attempt;
 *  - the body is read as `text()` and only the matched objects are parsed.
 *
 * The caller persists the returned `entries` inside one `model:meta` rewrite.
 */
export async function resolveFromDict(
  kv: DictKv | undefined,
  options: ResolveDictOptions,
): Promise<{ result: DictFetchResult; entries: Record<string, DictEntry> }> {
  const now = options.now ?? Date.now();
  const unknown = Array.from(new Set(options.unknownModels.map((m) => m.trim()).filter(Boolean))).slice(
    0,
    DICT_MAX_TARGETS,
  );
  const empty: Record<string, DictEntry> = {};
  if (!kv) {
    return {
      result: { attempted: false, skippedReason: "no-kv", status: "error", resolved: 0, unknown },
      entries: empty,
    };
  }
  if (unknown.length === 0) {
    return {
      result: { attempted: false, skippedReason: "no-targets", status: "ok", resolved: 0, unknown },
      entries: empty,
    };
  }

  // Fast path: serve from Cloudflare Cache API (24 h TTL) with 0 external
  // fetches and 0 KV writes across repeated sync batches.
  const cachedText = await readCachedDictBody();
  if (cachedText) {
    const { entries, validated, pending } = extractEntriesFromBody(cachedText, unknown, options.providerIds);
    return {
      result: {
        attempted: true,
        status: "ok",
        resolved: Object.keys(entries).length,
        unknown,
        validated,
        pending,
      },
      entries,
    };
  }

  const state = await readDictState(kv);
  if (!canAttemptFetch(state, now, options.force)) {
    return {
      result: {
        attempted: false,
        skippedReason: "cooldown",
        status: state.lastDictStatus || "error",
        resolved: 0,
        unknown,
      },
      entries: empty,
    };
  }

  // Claim the attempt before the network call: a crash leaves "running", and
  // the cooldown below stops it from retrying every request.
  await writeDictState(kv, { ...state, lastDictAttempt: now, lastDictStatus: "running" });

  let text = "";
  try {
    const fetcher = options.fetchImpl || fetch;
    const response = await fetcher(DICT_URL, {
      headers: { Accept: "application/json" },
      signal: typeof AbortSignal !== "undefined" && "timeout" in AbortSignal ? AbortSignal.timeout(15000) : undefined,
    });
    if (!response.ok) throw new Error(`models.dev HTTP ${response.status}`);
    text = await response.text();
    if (!text.includes("{")) throw new Error("models.dev returned an unexpected body");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await writeDictState(kv, { ...state, lastDictAttempt: now, lastDictStatus: "error", lastDictError: message });
    if (options.strict) throw err;
    return {
      result: { attempted: true, status: "error", resolved: 0, unknown, error: message },
      entries: empty,
    };
  }

  await writeCachedDictBody(text);

  const { entries, validated, pending } = extractEntriesFromBody(text, unknown, options.providerIds);

  await writeDictState(kv, {
    ...state,
    lastDictAttempt: now,
    lastDictStatus: "ok",
    lastDictFetch: now,
    lastDictError: undefined,
  });
  return {
    result: {
      attempted: true,
      status: "ok",
      resolved: Object.keys(entries).length,
      unknown,
      validated,
      pending,
    },
    entries,
  };
}

/** Builds the meta tuple for a freshly resolved dictionary entry. */
export function tupleFromDict(meta: ModelMeta): MetaTuple {
  return toTuple({ ...meta });
}
