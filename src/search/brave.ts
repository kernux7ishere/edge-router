import type { SearchRequest, SearchResultItem } from "@/types/search";

/**
 * Brave Search API driver (https://api.search.brave.com).
 */
export async function searchWithBrave(
  req: SearchRequest,
  apiKey: string
): Promise<SearchResultItem[]> {
  const count = Math.min(req.limit || 5, 10);
  const endpoint = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(req.query)}&count=${count}`;

  const res = await fetch(endpoint, {
    method: "GET",
    headers: {
      "X-Subscription-Token": apiKey.trim(),
      Accept: "application/json",
    },
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Brave Search API failed (${res.status}): ${errText}`);
  }

  const json = (await res.json()) as any;
  const webResults = json.web?.results || [];

  return webResults.slice(0, count).map((item: any) => ({
    title: item.title || "Brave Result",
    url: item.url || "",
    content: item.description || "",
    engine: "brave",
  }));
}
