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
  type CompiledRoute,
  type ListEndpoint,
} from "./compile";
import type { DictKv } from "./dict";
import { KIND } from "./types";

export interface CachedRoute {
  route: CompiledRoute;
  expires: number;
}

export const ROUTE_TTL_MS = 60_000;
export const ROUTE_NEGATIVE_TTL_MS = 15_000;
export const LIST_TTL_MS = 60_000;

const routeCache = new Map<string, CachedRoute>();
const pending = new Map<string, Promise<CompiledRoute | null>>();
const listCache = new Map<ListEndpoint, { body: string; expires: number }>();
const listPending = new Map<ListEndpoint, Promise<string>>();

/** 429 cooldowns per target (`provider\u0000upstream`). */
const cooldowns = new Map<string, number>();

export function resetRouteCaches(): void {
  routeCache.clear();
  pending.clear();
  listCache.clear();
  listPending.clear();
  cooldowns.clear();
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
    if (!(LIST_ENDPOINTS as readonly string[]).includes(part)) return null;
    if (part !== "all" && !out.includes(part as ListEndpoint)) out.push(part as ListEndpoint);
    if (part === "all") return ["all"];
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
 * The stored list is a JSON array of ready-made fragments, so building the body
 * is a string concatenation — no parse, no re-serialize of the fragments.
 */
export async function buildModelsBody(
  kv: DictKv | undefined,
  endpoint: ListEndpoint,
  ctx?: { waitUntil(p: Promise<unknown>): void },
  now: number = Date.now(),
): Promise<string> {
  const fragments = (await getModelList(kv, endpoint, ctx, now)).trim();
  // The stored value is already a JSON array of fragment objects, so it is
  // spliced in verbatim: no parse, no re-serialize.
  return `{"object":"list","data":${fragments === "" ? "[]" : fragments}}`;
}

/** Merged `/v1/models` body for one or more kinds (ids deduplicated). */
export async function buildModelsBodyForKinds(
  kv: DictKv | undefined,
  kinds: ListEndpoint[],
  ctx?: { waitUntil(p: Promise<unknown>): void },
  now: number = Date.now(),
): Promise<string> {
  if (kinds.length === 1) return buildModelsBody(kv, kinds[0], ctx, now);
  const seen = new Map<string, string>();
  for (const kind of kinds) {
    const list = await getModelList(kv, kind, ctx, now);
    let entries: unknown;
    try {
      entries = JSON.parse(list);
    } catch {
      continue;
    }
    if (!Array.isArray(entries)) continue;
    for (const frag of entries) {
      if (typeof frag !== "string") continue;
      const id = frag.includes('"id":"') ? frag.slice(frag.indexOf('"id":"') + 6).split('"')[0] : frag;
      seen.set(id, frag);
    }
  }
  const data = Array.from(seen.keys())
    .sort()
    .map((id) => seen.get(id)!)
    .join(",");
  return `{"object":"list","data":[${data}]}`;
}

/** Returns the ready `/v1/models` body for an endpoint (60 s isolate cache). */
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
      const raw = await kv.get(`${LIST_PREFIX}${endpoint}`);
      const body = typeof raw === "string" && raw ? raw : "[]";
      listCache.set(endpoint, { body, expires: Date.now() + LIST_TTL_MS });
      return body;
    } catch {
      return cached?.body || "[]";
    } finally {
      listPending.delete(endpoint);
    }
  })();
  listPending.set(endpoint, task);
  if (cached && ctx) ctx.waitUntil(task);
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
}

/**
 * Chooses the targets to try, in order: skip cooled-down ones, drop ones whose
 * known ctx is clearly too small for the request, and — if that removes
 * everything — fall back to the largest-context target instead of failing.
 */
export function pickTargets(route: CompiledRoute, options: PickTargetOptions = {}): Array<[string, string]> {
  const now = options.now ?? Date.now();
  const est = estimateTokens(options.contentLength || 0);
  const all = route.t.filter(([p, u]) => !isCoolingDown(p, u, now));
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

function targetCtx(route: CompiledRoute, _provider: string, _upstream: string): number {
  // Route-level `x` is the smallest ctx across targets (a safe lower bound).
  return route.x || 0;
}

// --- model name without parsing the body ---------------------------------------

const KEY_MODEL = '"model"';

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
 * can cancel the rest instead of reading it to EOF. With it unset the body is
 * read whole — the non-chat endpoints forward it upstream.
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
  let head = "";
  let found: string | null = null;
  const decoder = new TextDecoder();

  // Drain the head window (≤ 64 KB) looking for the key.
  while (buffered < headLimit && !found) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value?.byteLength) {
      chunks.push(value);
      buffered += value.byteLength;
    }
    head = decoder.decode(concat(chunks), { stream: true });
    found = readModelValue(head);
  }

  if (!found) {
    // The key can straddle the head window: scan the whole text held so far.
    found = readModelValue(decoder.decode(concat(chunks)));
  }
  if (found) {
    // Only the chat plan opts in: it never forwards this body, so the `tee()`
    // side of `request.clone()` must stop buffering the payload. Otherwise the
    // remaining chunks are kept for `replay()` (non-chat endpoints send them).
    const stop = options.cancelAfterPeek === true;
    if (stop) {
      cancelReader(reader);
    } else {
      // Read the rest here: `replay()` only serves bytes the peek already holds.
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value?.byteLength) chunks.push(value);
      }
      stopReader(reader);
    }
    return { model: found, body: replay(chunks, stop) };
  }

  // The name sits after the head window. `chunks` already holds the head; the
  // rest is streamed into `rest` while only the tail window stays decoded.
  // `cut` (cancelAfterPeek) keeps just the head — the caller never forwards it.
  const cut = options.cancelAfterPeek === true;
  const rest: Uint8Array[] = [];
  const tail: Uint8Array[] = [];
  let tailBytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value?.byteLength) continue;
    if (!cut) rest.push(value);
    tail.push(value);
    tailBytes += value.byteLength;
    // The head's last chunk can be part of the window too: keep it once.
    while (tailBytes > tailLimit && tail.length > 1) {
      tailBytes -= tail.shift()!.byteLength;
    }
  }
  stopReader(reader);
  // The scanner needs the payload from the root `{`: the name can follow a
  // large array, so decoding only the window would start mid-structure.
  const model = readModelValue(decoder.decode(concat([...chunks, ...tail])));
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
  | { kind: "found"; value: string }
  | { kind: "incomplete" }
  | { kind: "none" };

/** Depth-aware scan for a top-level `"model"` string value. */
export function scanModel(text: string): ModelScan {
  let depth = 0;
  let inString = false;
  let escape = false;
  let keyStart = -1;
  let i = 0;

  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (inString) {
      if (escape) {
        escape = false;
      } else if (code === BACKSLASH) {
        escape = true;
      } else if (code === QUOTE) {
        inString = false;
        if (keyStart >= 0 && depth === 1 && i - keyStart === 5 && text.startsWith("model", keyStart)) {
          // After the key: `:` then a string value.
          let cursor = i + 1;
          while (cursor < text.length && /\s/.test(text[cursor])) cursor++;
          if (cursor >= text.length) return { kind: "incomplete" };
          if (text.charCodeAt(cursor) !== COLON) {
            keyStart = -1;
            i++;
            continue;
          }
          cursor++;
          while (cursor < text.length && /\s/.test(text[cursor])) cursor++;
          if (cursor >= text.length) return { kind: "incomplete" };
          if (text.charCodeAt(cursor) !== QUOTE) {
            keyStart = -1;
            i++;
            continue;
          }
          // Read the escaped string body.
          let j = cursor + 1;
          let out = "";
          while (j < text.length) {
            const ch = text[j];
            if (ch === "\\") {
              out += ch + (text[j + 1] ?? "");
              j += 2;
              continue;
            }
            if (ch === '"') {
              try {
                return { kind: "found", value: JSON.parse(`"${out}"`) as string };
              } catch {
                return { kind: "found", value: out };
              }
            }
            out += ch;
            j++;
          }
          return { kind: "incomplete" };
        }
        keyStart = -1;
      }
      i++;
      continue;
    }
    if (code === QUOTE) {
      inString = true;
      keyStart = i + 1;
    } else if (code === OPEN_BRACE || code === OPEN_BRACKET) {
      depth++;
    } else if (code === CLOSE_BRACE || code === CLOSE_BRACKET) {
      depth--;
    }
    i++;
  }
  return inString ? { kind: "incomplete" } : { kind: "none" };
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
