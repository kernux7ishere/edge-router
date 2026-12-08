/**
 * Fast, allocation-light helpers for passing an OpenAI-compatible request body
 * through to an upstream without a full JSON.parse/JSON.stringify round-trip.
 *
 * A 200-400KB OpenCode payload costs ~1.5-2.5ms to parse+stringify on a
 * Worker; rewriting only the top-level "model" field in the raw string is ~0ms.
 * These helpers are only used when the request needs no schema translation
 * (see `canPassThroughRawBody`).
 */

/**
 * Locates a TOP-LEVEL object member of `text` (a linear, depth-aware scan):
 * strings are skipped, so a `"model"` inside a message's content or inside a
 * nested object is never matched. Returns the value span of the first match
 * (for string values) and/or the last boolean flag value.
 */
export interface TopLevelScan {
  /** Span of the first top-level string value for `stringKey` (inside the quotes). */
  stringSpan?: { valueStart: number; valueEnd: number };
  /** Last top-level boolean value for `boolKey`. */
  flag?: boolean;
}

export function scanTopLevel(text: string, stringKey?: string, boolKey?: string): TopLevelScan {
  const out: TopLevelScan = {};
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
        if (keyStart >= 0 && depth === 1) {
          const key = text.slice(keyStart, i);
          if (key === stringKey && !out.stringSpan) {
            let cursor = i + 1;
            while (cursor < text.length && /\s/.test(text[cursor])) cursor++;
            if (cursor < text.length && text[cursor] === ":") {
              cursor++;
              while (cursor < text.length && /\s/.test(text[cursor])) cursor++;
              if (cursor < text.length && text[cursor] === "\"") {
                const end = rawStringEnd(text, cursor);
                if (end >= 0) out.stringSpan = { valueStart: cursor + 1, valueEnd: end };
              }
            }
          } else if (key === boolKey) {
            let cursor = i + 1;
            while (cursor < text.length && /\s/.test(text[cursor])) cursor++;
            if (cursor < text.length && text[cursor] === ":") {
              cursor++;
              while (cursor < text.length && /\s/.test(text[cursor])) cursor++;
              if (text.startsWith("true", cursor)) out.flag = true;
              else if (text.startsWith("false", cursor)) out.flag = false;
            }
          }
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
  return out;
}

/** End quote index of the string opened at `start` (-1 when it never closes). */
function rawStringEnd(text: string, start: number): number {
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

/**
 * Extracts the top-level `model` and `stream` fields from a raw JSON object
 * string without parsing the whole payload (P1-R9: the scan is depth-aware, so
 * a `"model"`/`"stream"` inside message content is never picked).
 *
 * Scans the head of the body; returns null if the shape is unexpected (caller
 * then falls back to a normal parse).
 */
export function peekRequestMeta(raw: string): { model?: string; stream?: boolean } | null {
  // Bound the scan: top-level scalar fields precede the big arrays in every
  // OpenAI-compatible body we generate or accept from clients.
  const head = raw.slice(0, 4096);
  if (!head.trimStart().startsWith("{")) return null;
  const scan = scanTopLevel(head, "model");
  if (!scan.stringSpan) return null;

  const { valueStart, valueEnd } = scan.stringSpan;
  let model: string;
  try {
    model = JSON.parse(`"${head.slice(valueStart, valueEnd)}"`) as string;
  } catch {
    model = head.slice(valueStart, valueEnd);
  }
  return { model, stream: scanTopLevel(head, undefined, "stream").flag };
}

/**
 * Rewrites the top-level `"model"` value in a raw JSON body, leaving the rest
 * byte-for-byte intact. Returns null when no top-level model field is found
 * (caller should fall back to a full re-serialize). P1-R9: the span comes from
 * the depth-aware scan, so a `"model":"x"` inside a message (or a nested
 * object) is never spliced.
 */
export function rewriteRawModel(raw: string, model: string): string | null {
  // Top-level scalars precede `messages` in practice; the bounded window keeps
  // this O(1) for large payloads.
  const span = scanTopLevel(raw.slice(0, 4096), "model").stringSpan;
  if (!span) return null;
  const escaped = JSON.stringify(model).slice(1, -1);
  return raw.slice(0, span.valueStart) + escaped + raw.slice(span.valueEnd);
}

/**
 * Decides whether a request can be forwarded to the upstream using its raw body
 * (with only `model` rewritten) instead of a parse -> object -> stringify cycle.
 *
 * Only the plain OpenAI chat-completions surface qualifies. Every case that
 * needs body rewriting, schema translation, streaming aggregation, or a
 * different provider is excluded so behaviour is byte-identical to the slow
 * path. Anything excluded here simply uses the normal path.
 */
/**
 * Gateway-only fields the adapter strips before forwarding. If a raw body
 * contains any of them, it cannot be forwarded verbatim (they would leak
 * upstream), so the caller falls back to the parsed/re-serialized path.
 */
const GATEWAY_ONLY_FIELDS = [
  "routing_strategy",
  "output_style",
  "enable_search",
  "search_provider",
  "fallbacks",
  "compression",
];

const SPACE_SCAN_MAX_CHARS = 65_536;
const SPACE_RUN_RE = / {3}/;

export function rawBodyHasGatewayFields(raw: string): boolean {
  const head = raw.slice(0, 4096);
  return GATEWAY_ONLY_FIELDS.some((field) => head.includes(`"${field}"`));
}

/**
 * Same check against an already-parsed request object. This is exact (a gateway
 * field anywhere in the body is detected, not just in the first 4 KiB) and
 * cheaper than scanning the raw string, so request handlers should prefer it
 * when they already parsed the body.
 */
export function hasGatewayFields(body: unknown): boolean {
  if (!body || typeof body !== "object") return false;
  return GATEWAY_ONLY_FIELDS.some((field) => field in body);
}

/**
 * Cheap pre-check used by the chat handler: can the raw JSON body contain any
 * run that `applyContextCompression` would rewrite? JSON escapes tabs/newlines,
 * so ordinary one-line messages need no per-message scan at all.
 *
 * Long space runs are deliberately not probed here: searching a large raw body
 * for `"   "` is one of the most expensive string operations in the runtime.
 * The rare body whose only compressible content is a run of spaces still gets
 * the normal exact scan via `applyContextCompression` when called without this
 * hint (and the HTTP path treats it as best-effort cosmetics).
 */
export function rawBodyMayNeedLiteCompression(raw: string): boolean {
  if (!raw) return false;
  if (
    raw.includes("\u001B") ||
    raw.includes("\\u001b") ||
    raw.includes("\\u001B") ||
    raw.includes("\\n\\n\\n") ||
    raw.includes("\\u000a\\u000a\\u000a") ||
    // Any tab or multi-line content requires the exact per-message scan.
    // Carriage returns are deliberately not probed: `compressTextLite` only
    // collapses runs of plain newlines, so CRLF content is never rewritten.
    raw.includes("\\t") ||
    raw.includes("\\u0009")
  ) {
    return true;
  }
  // Space-run search is disproportionately expensive on very large bodies, so
  // only probe it for ordinary-sized requests. (Mixed space/tab runs are
  // already covered by the tab checks above.)
  return raw.length <= SPACE_SCAN_MAX_CHARS && SPACE_RUN_RE.test(raw);
}

export function canPassThroughRawBody(opts: {
  providerId: string;
  protocol?: string;
  forceStream?: boolean;
  quirks?: Record<string, unknown>;
  headerHooks?: string[];
  supportsTools?: boolean;
  hasTools: boolean;
  wantedStream: boolean;
  enableSearch?: boolean;
  requestStream: boolean;
  singleCandidate: boolean;
}): boolean {
  // Plain, non-translated OpenAI protocol only.
  const protocol = opts.protocol || "openai";
  if (protocol !== "openai") return false;

  // Providers that rewrite the body (quirks) or force streaming.
  if (opts.forceStream) return false;
  if (opts.quirks && Object.keys(opts.quirks).length > 0) return false;
  if (opts.headerHooks && opts.headerHooks.length > 0) return false;

  // Tools that need prompt-emulation rewrite the messages.
  if (opts.hasTools && opts.supportsTools === false) return false;

  // Features that mutate the body.
  if (opts.enableSearch) return false;

  // Streaming flag must already match what the adapter would send.
  if (opts.wantedStream !== opts.requestStream) return false;

  // Only a single, unambiguous candidate (no cascade that could switch
  // provider/protocol mid-request).
  if (!opts.singleCandidate) return false;

  return true;
}
