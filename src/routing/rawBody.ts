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
 * Extracts the top-level `model` and `stream` fields from a raw JSON object
 * string without parsing the whole payload.
 *
 * Scans the leading `{...}` until the `messages`/`tools` array would begin, so
 * it stays bounded for huge bodies. Returns null if the shape is unexpected
 * (caller then falls back to a normal parse).
 */
export function peekRequestMeta(raw: string): { model?: string; stream?: boolean } | null {
  // Bound the scan: top-level scalar fields precede the big arrays in every
  // OpenAI-compatible body we generate or accept from clients.
  const head = raw.slice(0, 4096);
  const modelMatch = /"model"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(head);
  const streamMatch = /"stream"\s*:\s*(true|false)/.exec(head);

  // basic sanity: it must look like an object
  if (!head.trimStart().startsWith("{")) return null;
  if (!modelMatch) return null;

  let model: string | undefined;
  try {
    model = JSON.parse(`"${modelMatch[1]}"`);
  } catch {
    model = modelMatch[1];
  }

  let stream: boolean | undefined;
  if (streamMatch) stream = streamMatch[1] === "true";
  return { model, stream };
}

/**
 * Rewrites the top-level `"model"` value in a raw JSON body, leaving the rest
 * byte-for-byte intact. Returns null when no top-level model field is found
 * (caller should fall back to a full re-serialize).
 */
export function rewriteRawModel(raw: string, model: string): string | null {
  // Find the first top-level "model" key. It precedes `messages` in practice;
  // the 4096-char window keeps this O(1) for large payloads.
  const head = raw.slice(0, 4096);
  const idx = head.search(/"model"\s*:\s*"/);
  if (idx === -1) return null;

  const valueStart = head.indexOf('"', head.indexOf(":", idx)) + 1;
  // Walk the (escaped) string literal to its closing quote.
  let i = valueStart;
  while (i < head.length) {
    const ch = head[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === '"') break;
    i++;
  }
  if (i >= head.length) return null;
  const escaped = JSON.stringify(model).slice(1, -1);
  return raw.slice(0, valueStart) + escaped + raw.slice(i);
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

export function rawBodyHasGatewayFields(raw: string): boolean {
  const head = raw.slice(0, 4096);
  return GATEWAY_ONLY_FIELDS.some((field) => head.includes(`"${field}"`));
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
