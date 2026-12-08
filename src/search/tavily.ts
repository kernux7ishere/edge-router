import type { SearchRequest, SearchResultItem } from "@/types/search";
import { clampSearchLimit } from "./providers";

/**
 * Tavily Search API driver.
 */
export async function searchWithTavily(
  req: SearchRequest,
  apiKey: string
): Promise<SearchResultItem[]> {
  if (!apiKey) throw new Error("Tavily API key is not configured");

  const body = {
    api_key: apiKey,
    query: req.query,
    search_depth: "basic",
    include_answer: true,
    // Clamped like Serper: upstream prices/caps search results and a raw
    // `limit` let a caller request hundreds.
    max_results: clampSearchLimit(req.limit),
    include_domains: req.filters?.include_domains,
    exclude_domains: req.filters?.exclude_domains,
  };

  const res = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });

  if (!res.ok) {
    throw new Error(`Tavily HTTP error ${res.status}: ${await res.text()}`);
  }

  const data = (await res.json()) as any;
  const items: SearchResultItem[] = [];

  if (data.answer) {
    items.push({
      title: "Search Summary (Tavily AI)",
      url: "https://tavily.com",
      content: data.answer,
      engine: "tavily-ai",
    });
  }

  for (const r of data.results || []) {
    items.push({
      title: r.title || "Result",
      url: r.url,
      content: r.content || "",
      score: r.score,
      engine: "tavily",
    });
  }

  return items;
}
