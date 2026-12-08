import type { WebFetchResponse } from "@/types/search";

export interface JinaReaderOptions {
  apiKey?: string;
  baseUrl?: string;
}

/**
 * Jina Reader driver (converts URLs into clean Markdown).
 */
export async function fetchWithJinaReader(
  targetUrl: string,
  options: JinaReaderOptions = {}
): Promise<WebFetchResponse> {
  const cleanTarget = targetUrl.trim();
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

  const markdownContent = await res.text();
  const firstLine = markdownContent.split("\n")[0] || "Web Content";
  const title = firstLine.replace(/^#+\s*/, "").slice(0, 80);

  return {
    url: cleanTarget,
    title,
    content: markdownContent,
    status: res.status,
  };
}
