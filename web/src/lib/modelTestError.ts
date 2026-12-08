/**
 * Human-readable text for a "Test Models" failure.
 *
 * Upstream errors are often pasted through as nested JSON blobs, e.g.
 * `{"error":{"message":"Gemini Error (404): {\n \"error\": {...}}"}}`. Showing
 * that raw on one line truncates it to unreadable noise, so unwrap the
 * `.error.message` chain (innermost message first) and keep the remaining body
 * as `details` for an expandable view.
 */

export interface ModelErrorView {
  /** The message to show inline (never JSON). */
  message: string;
  /** Full, pretty-printed text for the expandable "details" block. */
  details: string;
  /** True when `details` carries more than `message` (worth an expander). */
  hasDetails: boolean;
}

const MAX_UNWRAP_DEPTH = 6;

function tryParseJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

/** `message` from a parsed JSON value (`.error.message` → `.message` → string). */
function messageFromParsed(value: unknown): string {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return "";
  const obj = value as Record<string, unknown>;
  const err = obj.error;
  if (typeof err === "string") return err;
  if (err && typeof err === "object") {
    const inner = err as Record<string, unknown>;
    if (typeof inner.message === "string") return inner.message;
    if (typeof inner.error === "string") return inner.error;
  }
  if (typeof obj.message === "string") return obj.message;
  if (typeof obj.detail === "string") return obj.detail;
  return "";
}

function pretty(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

/** Locate the first JSON object/array in a string; reported index or -1. */
function firstJsonSpan(text: string): { start: number; value: unknown; end: number } | null {
  for (let start = 0; start < text.length; start++) {
    const ch = text[start];
    if (ch !== "{") continue;
    // Try progressively longer slices until one parses (balanced scans can be
    // fooled by braces inside strings, JSON.parse cannot).
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (c === "\\") escaped = true;
        else if (c === '"') inString = false;
        continue;
      }
      if (c === '"') inString = true;
      else if (c === "{") depth += 1;
      else if (c === "}") {
        depth -= 1;
        if (depth === 0) {
          const value = tryParseJson(text.slice(start, i + 1));
          if (value !== undefined) return { start, value, end: i + 1 };
          break;
        }
      }
    }
  }
  return null;
}

/** Collapse whitespace so multi-line JSON does not blow up a one-liner. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function formatModelTestError(raw: string | undefined | null): ModelErrorView {
  const text = (raw ?? "").trim();
  if (!text) return { message: "", details: "", hasDetails: false };

  let message = text;
  let embedded: unknown;
  let sawJson = false;

  const parsedWhole = tryParseJson(text);
  if (parsedWhole !== undefined) {
    sawJson = true;
    const inner = messageFromParsed(parsedWhole);
    if (inner) message = inner;
  } else {
    const span = firstJsonSpan(text);
    if (span) {
      sawJson = true;
      embedded = span.value;
      const inner = messageFromParsed(span.value);
      if (inner) {
        const prefix = text.slice(0, span.start).trim();
        message = prefix ? `${prefix} ${inner}` : inner;
      }
    }
  }

  // Unwrap a message that is itself JSON (`...: { "error": { ... } }`).
  for (let depth = 0; depth < MAX_UNWRAP_DEPTH; depth++) {
    const nested = firstJsonSpan(message);
    if (!nested || nested.start < 0) break;
    const inner = messageFromParsed(nested.value);
    if (!inner) break;
    const prefix = message.slice(0, nested.start).trim().replace(/[:\s]+$/, "");
    message = prefix ? `${prefix}: ${inner}` : inner;
    embedded = nested.value;
  }

  message = oneLine(message);

  const details = sawJson ? pretty(embedded ?? parsedWhole ?? text) : text;
  const hasDetails = details.trim() !== message && details.trim().length > message.length;
  return { message, details: hasDetails ? details : text, hasDetails };
}
