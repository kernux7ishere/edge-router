import type { SearchRequest, SearchResultItem } from "@/types/search";

/**
 * SearXNG instance search driver.
 */
export async function searchWithSearXNG(
  req: SearchRequest,
  baseUrl?: string
): Promise<SearchResultItem[]> {
  if (!baseUrl || baseUrl.trim() === "") {
    throw new Error("SearXNG instance URL is not configured");
  }

  const cleanBase = baseUrl.trim().replace(/\/+$/, "");
  const params = new URLSearchParams({
    q: req.query,
    format: "json",
    categories: req.search_type === "news" ? "news" : "general",
  });

  if (req.language) params.set("language", req.language);
  if (req.time_range && req.time_range !== "any") params.set("time_range", req.time_range);

  const targetUrl = `${cleanBase}/search?${params.toString()}`;

  const res = await fetch(targetUrl, {
    method: "GET",
    headers: {
      Accept: "application/json",
      "User-Agent": "EdgeRouter/1.0",
    },
  });

  if (!res.ok) {
    throw new Error(`SearXNG HTTP error ${res.status}: ${await res.text()}`);
  }

  const data = (await res.json()) as {
    results?: Array<{
      title: string;
      url: string;
      content: string;
      publishedDate?: string;
      score?: number;
      engine?: string;
    }>;
  };

  const limit = req.limit || 5;
  return (data.results || []).slice(0, limit).map((r) => ({
    title: r.title || "Untitled",
    url: r.url,
    content: r.content || "",
    published_date: r.publishedDate,
    score: r.score,
    engine: r.engine || "searxng",
  }));
}
