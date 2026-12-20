import type { WebFetchResponse } from "@/types/search";
import { extractMarkdownHeading, SEARCH_REQUEST_TIMEOUT_MS, sendJsonPost } from "./http";

export interface FirecrawlScrapeOptions {
  apiKey: string;
  baseUrl?: string;
  onlyMainContent?: boolean;
}

interface FirecrawlScrapePayload {
  success?: boolean;
  error?: string;
  data?: {
    markdown?: string;
    content?: string;
    metadata?: { title?: string; sourceURL?: string };
  };
}

export async function fetchWithFirecrawl(
  targetUrl: string,
  opts: FirecrawlScrapeOptions,
): Promise<WebFetchResponse> {
  const normalizedTarget = targetUrl.trim();
  const token = opts.apiKey.trim();
  if (!token) throw new Error("Firecrawl requires an API key");

  const origin = (opts.baseUrl || "https://api.firecrawl.dev").replace(/\/+$/, "");
  const payload = await sendJsonPost<FirecrawlScrapePayload>({
    url: `${origin}/v2/scrape`,
    label: "Firecrawl",
    headers: { Authorization: `Bearer ${token}` },
    timeoutMs: SEARCH_REQUEST_TIMEOUT_MS,
    body: {
      url: normalizedTarget,
      formats: ["markdown"],
      ...(opts.onlyMainContent ? { onlyMainContent: true } : {}),
    },
  });

  if (payload.success === false) {
    throw new Error(`Firecrawl error: ${payload.error || "scrape failed"}`);
  }

  const body = (payload.data?.markdown || payload.data?.content || "").trim();
  if (!body) throw new Error("Firecrawl returned an empty page");

  return {
    url: payload.data?.metadata?.sourceURL || normalizedTarget,
    title: extractMarkdownHeading(body, payload.data?.metadata?.title),
    content: body,
    status: 200,
  };
}
