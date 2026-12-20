import type { WebFetchResponse } from "@/types/search";
import { validateSafeOutboundUrl } from "@/config/urlSafety";
import { extractMarkdownHeading, SEARCH_REQUEST_TIMEOUT_MS } from "./http";

export const JINA_MAX_CONTENT_CHARS = 200_000;

export interface JinaReaderOptions {
  apiKey?: string;
  baseUrl?: string;
  maxBytes?: number;
}

const utf8 = new TextDecoder();

export function isHttpUrl(candidate: string): boolean {
  try {
    const u = new URL(candidate);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

export async function readBoundedText(
  response: Response,
  byteCap: number,
): Promise<{ text: string; truncated: boolean }> {
  const stream = response.body?.getReader();
  if (!stream) return { text: "", truncated: false };

  const parts: Uint8Array[] = [];
  let bytesRead = 0;
  let clipped = false;

  try {
    while (true) {
      const step = await stream.read();
      if (step.done) break;
      const chunk = step.value;
      if (!chunk || chunk.byteLength === 0) continue;

      const remaining = byteCap - bytesRead;
      if (chunk.byteLength > remaining) {
        if (remaining > 0) {
          parts.push(chunk.subarray(0, remaining));
          bytesRead = byteCap;
        }
        clipped = true;
        break;
      }
      parts.push(chunk);
      bytesRead += chunk.byteLength;
    }
  } finally {
    if (clipped) await stream.cancel().catch(() => {});
  }

  const combined = new Uint8Array(bytesRead);
  let cursor = 0;
  for (const part of parts) {
    combined.set(part, cursor);
    cursor += part.byteLength;
  }
  return { text: utf8.decode(combined), truncated: clipped };
}

export async function fetchWithJinaReader(
  targetUrl: string,
  opts: JinaReaderOptions = {},
): Promise<WebFetchResponse> {
  const normalizedTarget = targetUrl.trim();
  if (!isHttpUrl(normalizedTarget)) {
    throw new Error("Jina Reader only fetches absolute http:// or https:// URLs");
  }
  const safety = validateSafeOutboundUrl(normalizedTarget, { allowHttp: true });
  if (!safety.ok) {
    throw new Error(`Jina Reader blocked unsafe target URL: ${safety.reason}`);
  }

  const origin = (opts.baseUrl || "https://r.jina.ai").replace(/\/+$/, "");
  const headers: Record<string, string> = {
    Accept: "text/markdown",
    "X-Return-Format": "markdown",
    "User-Agent": "EdgeRouter/1.0",
  };
  const token = opts.apiKey?.trim();
  if (token) headers.Authorization = `Bearer ${token}`;

  const response = await fetch(`${origin}/${normalizedTarget}`, {
    headers,
    signal: AbortSignal.timeout(SEARCH_REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`Jina Reader HTTP error ${response.status}`);
  }

  const { text, truncated } = await readBoundedText(
    response,
    opts.maxBytes ?? JINA_MAX_CONTENT_CHARS,
  );
  return {
    url: normalizedTarget,
    title: extractMarkdownHeading(text),
    content: text,
    status: response.status,
    ...(truncated ? { truncated: true } : {}),
  };
}
