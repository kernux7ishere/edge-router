import type { WebFetchResponse } from "@/types/search";

export interface FirecrawlScrapeOptions {
  apiKey: string;
  baseUrl?: string;
  /** Strip navigation, footers and other boilerplate from the markdown. */
  onlyMainContent?: boolean;
}

function deriveTitle(markdown: string, metaTitle?: unknown): string {
  const meta = typeof metaTitle === "string" ? metaTitle.trim() : "";
  if (meta) return meta.slice(0, 80);
  const heading = markdown.split("\n").find((line) => line.trim().startsWith("#"));
  const title = (heading || markdown.split("\n")[0] || "Web Content").replace(/^#+\s*/, "").trim();
  return title.slice(0, 80) || "Web Content";
}

/**
 * Firecrawl scrape driver (JS-aware crawl → clean Markdown).
 *
 * Used by /v1/web/fetch as the fallback after Jina Reader. Mirrors the
 * `WebFetchResponse` shape returned by `fetchWithJinaReader`.
 */
export async function fetchWithFirecrawl(
  targetUrl: string,
  options: FirecrawlScrapeOptions
): Promise<WebFetchResponse> {
  const cleanTarget = targetUrl.trim();
  const apiKey = options.apiKey.trim();
  if (!apiKey) throw new Error("Firecrawl requires an API key");

  const baseUrl = (options.baseUrl || "https://api.firecrawl.dev").replace(/\/+$/, "");
  const res = await fetch(`${baseUrl}/v1/scrape`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      url: cleanTarget,
      formats: ["markdown"],
      ...(options.onlyMainContent ? { onlyMainContent: true } : {}),
    }),
    signal: AbortSignal.timeout(8000),
  });

  if (!res.ok) throw new Error(`Firecrawl HTTP ${res.status}`);

  const payload = (await res.json()) as {
    success?: boolean;
    error?: string;
    data?: { markdown?: string; content?: string; metadata?: { title?: string; sourceURL?: string } };
  };
  if (payload.success === false) {
    throw new Error(`Firecrawl error: ${payload.error || "scrape failed"}`);
  }
  // Cloudflare Workers in front of Firecrawl sometimes drop `success`; a 200
  // response without it but with markdown is still a usable scrape.

  const data = payload.data || {};
  const content = (data.markdown || data.content || "").trim();
  if (!content) throw new Error("Firecrawl returned an empty page");

  return {
    url: data.metadata?.sourceURL || cleanTarget,
    title: deriveTitle(content, data.metadata?.title),
    content,
    status: res.status,
  };
}
