import type { WebFetchResponse } from "@/types/search";
import { validateSafeOutboundUrl } from "@/config/urlSafety";

const TEXT_DECODER = new TextDecoder();

export interface JinaReaderOptions {
  apiKey?: string;
  baseUrl?: string;
  /** Response byte cap (default `JINA_MAX_CONTENT_CHARS`). */
  maxBytes?: number;
}

/**
 * Jina Reader driver (converts URLs into clean Markdown).
 */
/** Largest page body read from Jina Reader (chars). */
export const JINA_MAX_CONTENT_CHARS = 200_000;

/** True when `url` is an absolute http(s) URL (fetch targets only). */
export function isHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Reads at most `limit` bytes of a response body, then cancels the rest — a
 * huge page is never buffered whole.
 */
export async function readBoundedText(res: Response, limit: number): Promise<{ text: string; truncated: boolean }> {
  const reader = res.body?.getReader();
  if (!reader) return { text: "", truncated: false };
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > limit) {
        chunks.push(value.subarray(0, Math.max(0, limit - total)));
        total = limit;
        truncated = true;
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    if (truncated) await reader.cancel().catch(() => {});
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: TEXT_DECODER.decode(merged), truncated };
}

/**
 * Jina Reader driver (converts URLs into clean Markdown).
 *
 * Only absolute http(s) targets are fetched (the target is interpolated into
 * the Jina path), and the page is capped at `JINA_MAX_CONTENT_CHARS` so a
 * multi-MB page cannot exhaust the isolate.
 */
export async function fetchWithJinaReader(
  targetUrl: string,
  options: JinaReaderOptions = {}
): Promise<WebFetchResponse> {
  const cleanTarget = targetUrl.trim();
  if (!isHttpUrl(cleanTarget)) {
    throw new Error("Jina Reader only fetches absolute http:// or https:// URLs");
  }
  const safeCheck = validateSafeOutboundUrl(cleanTarget, { allowHttp: true });
  if (!safeCheck.ok) {
    throw new Error(`Jina Reader blocked unsafe target URL: ${safeCheck.reason}`);
  }
  const baseUrl = (options.baseUrl || "https://r.jina.ai").replace(/\/+$/, "");
  const jinaUrl = `${baseUrl}/${cleanTarget}`;

  const headers: Record<string, string> = {
    Accept: "text/markdown",
    "X-Return-Format": "markdown",
    "User-Agent": "EdgeRouter/1.0",
  };
  const apiKey = options.apiKey?.trim();
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const res = await fetch(jinaUrl, { headers, signal: AbortSignal.timeout(8000) });

  if (!res.ok) {
    throw new Error(`Jina Reader HTTP error ${res.status}`);
  }

  const { text, truncated } = await readBoundedText(res, options.maxBytes ?? JINA_MAX_CONTENT_CHARS);
  const markdownContent = text;
  const firstLine = markdownContent.split("\n")[0] || "Web Content";
  const title = firstLine.replace(/^#+\s*/, "").slice(0, 80);

  return {
    url: cleanTarget,
    title,
    content: markdownContent,
    status: res.status,
    ...(truncated ? { truncated: true } : {}),
  };
}
