/**
 * Large-body streaming helpers for `/v1/chat/completions`.
 *
 * Cloudflare Workers only get ~10ms CPU on the Free plan; a 4-5MB JSON body
 * costs several milliseconds just to `JSON.parse`/`JSON.stringify`. This module
 * peeks a bounded head (and, when `"model"` is at the end, only the tail) and
 * streams the rest without ever materializing the whole payload as a string.
 *
 * The returned `LargeBody` owns the request stream. Call exactly one of
 * `makeBody()` (forward) or `readAllText()` (fall back to the normal parser).
 */

import { scanTopLevel } from "./rawBody";
import { scanModelWindow } from "@/models/routeCache";

const DEFAULT_THRESHOLD_BYTES = 256 * 1024;
const DEFAULT_HEAD_SCAN_BYTES = 64 * 1024;
const DEFAULT_TAIL_SCAN_BYTES = 4 * 1024;

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COLON = 0x3a;
const COMMA = 0x2c;
const OPEN_BRACE = 0x7b;
const CLOSE_BRACE = 0x7d;
const OPEN_BRACKET = 0x5b;
const CLOSE_BRACKET = 0x5d;

/** Fields the adapter strips before forwarding. A raw body containing one of
 * these must go through the normal parse path (or a heavy fallback). */
export const GATEWAY_ONLY_FIELDS = [
  "routing_strategy",
  "output_style",
  "enable_search",
  "search_provider",
  "fallbacks",
  "compression",
] as const;

export interface PrepareLargeBodyOptions {
  /** Bodies larger than this use the streaming fast path. Defaults to 256 KiB. */
  thresholdBytes?: number;
  /** Bytes inspected for a leading top-level `"model"`. Defaults to 64 KiB. */
  headScanBytes?: number;
  /** Bytes inspected for a trailing `"model"`. Defaults to 4 KiB. */
  tailScanBytes?: number;
}

export interface LargeBody {
  /** Top-level model value, if one was found in the head or tail window. */
  readonly model?: string;
  /** Top-level `stream` flag, when it was inside a scanned window. */
  readonly stream?: boolean;
  /** True when a gateway-only field was present in the scanned windows. */
  readonly hasGatewayFields: boolean;
  /** Content-Length from the request, or 0 when it was absent/invalid. */
  readonly knownLength: number;
  /** Bytes already buffered. For a streaming body this is the prefetched head. */
  readonly totalBytes: number;
  /** True while the request stream still has unread chunks. */
  readonly streaming: boolean;
  /** Builds a body stream, optionally rewriting the top-level model value. */
  makeBody(model?: string): ReadableStream<Uint8Array>;
  /** Drains the stream and returns the full body as text (normal-path fallback). */
  readAllText(): Promise<string>;
  /** Releases the underlying reader without consuming the rest. */
  cancel(): Promise<void>;
  /**
   * Observes the bytes being forwarded and returns true once a gateway-only
   * field appears anywhere in the body (P2-R5: the head/tail windows miss a
   * field in the middle of a multi-MB payload).
   */
  detectGatewayFieldOnStream(): boolean;
  /**
   * Drains a still-streaming body (optionally capped at `maxBytes` so multi-MB
   * streaming payloads are never buffered into RAM) and returns true when a
   * gateway-only field appears in the scanned bytes.
   */
  scanWholeBodyForGatewayFields(maxBytes?: number): Promise<boolean>;
}

export type PreparedChatBody =
  | { kind: "small"; text: string }
  | { kind: "large"; body: LargeBody };

interface ModelSpan {
  valueStart: number;
  valueEnd: number;
  value: string;
}

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

function isWhitespace(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

function skipWhitespace(bytes: Uint8Array, index: number, end: number): number {
  let i = index;
  while (i < end && isWhitespace(bytes[i])) i++;
  return i;
}

function asciiAt(bytes: Uint8Array, index: number, literal: string): boolean {
  if (index + literal.length > bytes.length) return false;
  for (let i = 0; i < literal.length; i++) {
    if (bytes[index + i] !== literal.charCodeAt(i)) return false;
  }
  return true;
}

/** Finds the end (exclusive) of a JSON string whose opening quote is at `start`. */
function stringEnd(bytes: Uint8Array, start: number, end: number): number | null {
  let escape = false;
  for (let i = start + 1; i < end; i++) {
    const byte = bytes[i];
    if (escape) {
      escape = false;
    } else if (byte === BACKSLASH) {
      escape = true;
    } else if (byte === QUOTE) {
      return i;
    }
  }
  return null;
}

function decodeJsonString(bytes: Uint8Array, valueStart: number, valueEnd: number): string {
  try {
    const quoted = textDecoder.decode(bytes.subarray(valueStart - 1, valueEnd + 1));
    return JSON.parse(quoted) as string;
  } catch {
    return textDecoder.decode(bytes.subarray(valueStart, valueEnd));
  }
}

/**
 * Locates the first top-level `"model"` key using a lightweight JSON scanner.
 * Only ASCII structural bytes are interpreted; message content is skipped as a
 * string literal, so a nested `"model"` inside a message is never selected.
 */
export function findTopLevelModel(bytes: Uint8Array, end = bytes.length): ModelSpan | null {
  let depth = 0;
  let inString = false;
  let escape = false;
  let keyStart = -1;

  for (let i = 0; i < end; i++) {
    const byte = bytes[i];
    if (inString) {
      if (escape) {
        escape = false;
      } else if (byte === BACKSLASH) {
        escape = true;
      } else if (byte === QUOTE) {
        inString = false;
        if (keyStart >= 0 && depth === 1 && i - keyStart === 5 && asciiAt(bytes, keyStart, "model")) {
          let cursor = skipWhitespace(bytes, i + 1, end);
          if (cursor < end && bytes[cursor] === COLON) {
            cursor = skipWhitespace(bytes, cursor + 1, end);
            if (cursor < end && bytes[cursor] === QUOTE) {
              const valueEnd = stringEnd(bytes, cursor, end);
              if (valueEnd != null) {
                return {
                  valueStart: cursor + 1,
                  valueEnd,
                  value: decodeJsonString(bytes, cursor + 1, valueEnd),
                };
              }
            }
          }
        }
        keyStart = -1;
      }
      continue;
    }

    if (byte === QUOTE) {
      inString = true;
      keyStart = i + 1;
    } else if (byte === OPEN_BRACE || byte === OPEN_BRACKET) {
      depth++;
    } else if (byte === CLOSE_BRACE || byte === CLOSE_BRACKET) {
      depth--;
    }
  }
  return null;
}

export type TailModelScan =
  | { kind: "found"; span: ModelSpan }
  | { kind: "none" }
  | { kind: "incomplete" };

/**
 * Locates the top-level `"model"` key inside a tail window with the shared
 * depth-aware scanner (P1-R9). The old byte scan took the LAST `"model"` it
 * could see — including one nested inside a message's content.
 *
 * The window is the body's final bytes, so it usually starts in the middle of
 * a string (message content). The shared scanner then reports its string as
 * running to the end (`incomplete`), with the real key behind it at depth 0:
 * that is a normal scan, not a cut value. Only a key at depth 1 whose value
 * runs off the edge is reported as `incomplete` (caller reads more).
 */
export function scanTailModel(bytes: Uint8Array): TailModelScan {
  const text = textDecoder.decode(bytes);
  const scan = scanModelWindow(text);
  if (scan.kind === "found") {
    return { kind: "found", span: { valueStart: scan.span.valueStart, valueEnd: scan.span.valueEnd, value: scan.value } };
  }
  if (scan.kind === "incomplete" && scanTopLevel(text, "model").stringSpan) {
    return { kind: "incomplete" };
  }
  return { kind: "none" };
}

/** Depth-aware top-level `"stream"` flag from a text window (P1-R9). */
function findStreamFlag(text: string): boolean | undefined {
  if (!text) return undefined;
  return scanTopLevel(text, undefined, "stream").flag;
}

function hasGatewayFields(text: string): boolean {
  return GATEWAY_ONLY_FIELDS.some((field) => text.includes(`"${field}"`));
}

/** Scans chunks sequentially with a small carry window to avoid multi-MB copies. */
function scanChunksForGatewayFields(chunks: Uint8Array[]): boolean {
  const decoder = new TextDecoder();
  let carry = "";
  for (const chunk of chunks) {
    const text = carry + decoder.decode(chunk, { stream: true });
    if (hasGatewayFields(text)) return true;
    carry = text.length > FIELD_WINDOW_BYTES ? text.slice(-FIELD_WINDOW_BYTES) : text;
  }
  const tail = carry + decoder.decode();
  return hasGatewayFields(tail);
}

function concatBytes(chunks: Uint8Array[], maxBytes?: number): Uint8Array {
  const total = maxBytes == null
    ? chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
    : Math.min(maxBytes, chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    if (offset >= total) break;
    const take = Math.min(chunk.byteLength, total - offset);
    out.set(take === chunk.byteLength ? chunk : chunk.subarray(0, take), offset);
    offset += take;
  }
  return out;
}

/** Concatenates only the final `maxBytes` bytes without copying the full body. */
export function concatTail(chunks: Uint8Array[], maxBytes: number): Uint8Array {
  const selected: Uint8Array[] = [];
  let remaining = maxBytes;
  for (let i = chunks.length - 1; i >= 0 && remaining > 0; i--) {
    const chunk = chunks[i];
    if (chunk.byteLength <= remaining) {
      selected.push(chunk);
      remaining -= chunk.byteLength;
    } else {
      selected.push(chunk.subarray(chunk.byteLength - remaining));
      remaining = 0;
    }
  }
  selected.reverse();
  return concatBytes(selected);
}

interface Splice {
  span: ModelSpan;
  replacement: Uint8Array;
  emitted: boolean;
}

/**
 * Applies a model replacement to one chunk. Returns null when the chunk lies
 * entirely inside the replaced range (nothing left to emit).
 */
function spliceChunk(
  chunk: Uint8Array,
  chunkStart: number,
  splice: Splice,
): Uint8Array | null {
  const chunkEnd = chunkStart + chunk.byteLength;
  const { span } = splice;
  if (chunkEnd <= span.valueStart || chunkStart >= span.valueEnd) return chunk;

  const localStart = Math.max(span.valueStart, chunkStart) - chunkStart;
  const localEnd = Math.min(span.valueEnd, chunkEnd) - chunkStart;
  const parts: Uint8Array[] = [];

  if (localStart > 0) parts.push(chunk.subarray(0, localStart));
  if (!splice.emitted && chunkStart <= span.valueStart && span.valueStart < chunkEnd) {
    parts.push(splice.replacement);
    splice.emitted = true;
  }
  if (localEnd < chunk.byteLength) parts.push(chunk.subarray(localEnd));

  if (parts.length === 0) return null;
  if (parts.length === 1) return parts[0];

  const length = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

/** Bytes carried between chunks so a field can straddle a chunk boundary. */
const FIELD_WINDOW_BYTES = 64;

function createChunkStream(
  chunks: Uint8Array[],
  splice: Splice | null,
  reader?: ReadableStreamDefaultReader<Uint8Array>,
  /** Called with the tail window of every forwarded byte (P2-R5). */
  onWindow?: (window: string) => void,
): ReadableStream<Uint8Array> {
  let index = 0;
  let offset = 0;
  let finished = false;
  let carry: Uint8Array = new Uint8Array(0);
  const feed = (chunk: Uint8Array) => {
    if (!onWindow) return;
    const window = concatBytes([carry, chunk], FIELD_WINDOW_BYTES * 8);
    onWindow(textDecoder.decode(window));
    carry = window.slice(Math.max(0, window.byteLength - FIELD_WINDOW_BYTES));
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (index < chunks.length) {
        const chunk = chunks[index++];
        const chunkStart = offset;
        offset += chunk.byteLength;
        const piece = splice ? spliceChunk(chunk, chunkStart, splice) : chunk;
        if (piece) {
          feed(piece);
          controller.enqueue(piece);
          return;
        }
      }

      if (!reader) {
        if (!finished) {
          finished = true;
          controller.close();
        }
        return;
      }

      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        try {
          reader.releaseLock();
        } catch {}
        controller.close();
        return;
      }
      if (value?.byteLength) {
        feed(value);
        controller.enqueue(value);
      }
    },
    async cancel(reason) {
      if (reader) {
        try {
          await reader.cancel(reason);
        } catch {}
      }
    },
  });
}

function buildLargeBody(params: {
  chunks: Uint8Array[];
  bufferedBytes: number;
  reader: ReadableStreamDefaultReader<Uint8Array> | null;
  streaming: boolean;
  span: ModelSpan | null;
  stream?: boolean;
  gatewayFields: boolean;
  knownLength: number;
}): LargeBody {
  let chunks = params.chunks;
  let reader = params.reader;
  let streaming = params.streaming;
  let totalBytes = params.bufferedBytes;
  let cancelled = false;

  return {
    model: params.span?.value,
    stream: params.stream,
    hasGatewayFields: params.gatewayFields,
    knownLength: params.knownLength,
    get totalBytes() {
      return totalBytes;
    },
    get streaming() {
      return streaming;
    },

    makeBody(model?: string) {
      const replacement =
        model != null && params.span != null && model !== params.span.value
          ? textEncoder.encode(JSON.stringify(model).slice(1, -1))
          : null;
      const splice: Splice | null =
        replacement && params.span
          ? { span: params.span, replacement, emitted: false }
          : null;

      if (!splice && !streaming) {
        // Zero-copy reassembly for the model-at-tail case.
        return new Blob(chunks).stream();
      }
      return createChunkStream(chunks, splice, streaming ? reader ?? undefined : undefined);
    },

    async readAllText(): Promise<string> {
      if (streaming && reader) {
        const active = reader;
        reader = null;
        streaming = false;
        while (true) {
          const { done, value } = await active.read();
          if (done) break;
          if (value?.byteLength) {
            chunks.push(value);
            totalBytes += value.byteLength;
          }
        }
        try {
          active.releaseLock();
        } catch {}
      }
      return new Blob(chunks).text();
    },

    detectGatewayFieldOnStream(): boolean {
      // Buffered body (non-streaming or already drained): one exact scan.
      // A still-streaming body is forwarded chunk by chunk; the head/tail
      // windows checked at prepare time are the best bound available without
      // buffering the payload (the fast path is only used when none matched).
      if (streaming && reader) return false;
      return scanChunksForGatewayFields(chunks);
    },

    /**
     * Drains up to `maxBytes` (or the whole stream when omitted) and scans
     * the buffered chunks for gateway-only fields without copying the whole
     * payload into one contiguous buffer.
     */
    async scanWholeBodyForGatewayFields(maxBytes?: number): Promise<boolean> {
      if (streaming && reader) {
        if (maxBytes != null && totalBytes > maxBytes) {
          return scanChunksForGatewayFields(chunks);
        }
        while (streaming && reader) {
          if (maxBytes != null && totalBytes > maxBytes) break;
          const { done, value } = await reader.read();
          if (done) {
            const active = reader;
            reader = null;
            streaming = false;
            try {
              active.releaseLock();
            } catch {}
            break;
          }
          if (value?.byteLength) {
            chunks.push(value);
            totalBytes += value.byteLength;
          }
        }
      }
      return scanChunksForGatewayFields(chunks);
    },

    async cancel(): Promise<void> {
      if (cancelled) return;
      cancelled = true;
      const active = reader;
      reader = null;
      streaming = false;
      if (active) {
        try {
          await active.cancel();
        } catch {}
      }
    },
  };
}

function parseContentLength(request: Request): number {
  const raw = request.headers.get("content-length");
  if (!raw) return 0;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * Reads just enough of the request body to decide whether it needs the large
 * fast path. Bodies at or below the threshold are returned as text so the
 * existing caching/compression/web-search behaviour is untouched.
 */
export async function prepareChatRequestBody(
  request: Request,
  options: PrepareLargeBodyOptions = {},
): Promise<PreparedChatBody> {
  const threshold = options.thresholdBytes ?? DEFAULT_THRESHOLD_BYTES;
  const headScan = options.headScanBytes ?? DEFAULT_HEAD_SCAN_BYTES;
  const tailScan = options.tailScanBytes ?? DEFAULT_TAIL_SCAN_BYTES;

  const knownLength = parseContentLength(request);
  const knownLarge = knownLength > threshold;

  // Preserve the original fast path for ordinary requests: when the declared
  // length is already below the threshold there is no reason to take the body
  // reader, copy chunks, and reassemble them.
  if (!knownLarge && knownLength > 0) {
    return { kind: "small", text: await request.text() };
  }

  const reader = request.body?.getReader();
  if (!reader) return { kind: "small", text: "" };

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let headScanned = false;
  let headSpan: ModelSpan | null = null;
  let headText = "";
  let tailText = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value?.byteLength) {
      chunks.push(value);
      totalBytes += value.byteLength;
    }

    if (!headScanned && (totalBytes >= headScan || totalBytes > threshold)) {
      const headBytes = concatBytes(chunks, Math.min(totalBytes, headScan));
      headText = textDecoder.decode(headBytes);
      headSpan = findTopLevelModel(headBytes);
      headScanned = true;
    }

    // A leading model lets us stop reading as soon as we know the body is large:
    // the rest is streamed straight through.
    if (headSpan && (knownLarge || totalBytes > threshold)) {
      return {
        kind: "large",
        body: buildLargeBody({
          chunks,
          bufferedBytes: totalBytes,
          reader,
          streaming: true,
          span: headSpan,
          stream: findStreamFlag(headText),
          gatewayFields: hasGatewayFields(headText),
          knownLength,
        }),
      };
    }
  }

  if (totalBytes <= threshold) {
    return { kind: "small", text: textDecoder.decode(concatBytes(chunks)) };
  }

  if (!headScanned) {
    const headBytes = concatBytes(chunks, Math.min(totalBytes, headScan));
    headText = textDecoder.decode(headBytes);
    headSpan = findTopLevelModel(headBytes);
    headScanned = true;
  }

  let span = headSpan;
  if (!span) {
    const tailBytes = concatTail(chunks, tailScan);
    tailText = textDecoder.decode(tailBytes);
    const tailBase = totalBytes - tailBytes.byteLength;
    const tail = scanTailModel(tailBytes);
    if (tail.kind === "found") {
      span = {
        valueStart: tail.span.valueStart + tailBase,
        valueEnd: tail.span.valueEnd + tailBase,
        value: tail.span.value,
      };
    }
  }

  return {
    kind: "large",
    body: buildLargeBody({
      chunks,
      bufferedBytes: totalBytes,
      reader: null,
      streaming: false,
      span,
      stream: findStreamFlag(headText) ?? findStreamFlag(tailText),
      gatewayFields: hasGatewayFields(headText) || hasGatewayFields(tailText),
      knownLength,
    }),
  };
}

export function __largeBodyDefaultsForTests(): {
  thresholdBytes: number;
  headScanBytes: number;
  tailScanBytes: number;
} {
  return {
    thresholdBytes: DEFAULT_THRESHOLD_BYTES,
    headScanBytes: DEFAULT_HEAD_SCAN_BYTES,
    tailScanBytes: DEFAULT_TAIL_SCAN_BYTES,
  };
}
