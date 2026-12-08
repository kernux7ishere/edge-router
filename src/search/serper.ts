import type { SearchRequest, SearchResultItem } from "@/types/search";
import { clampSearchLimit } from "./providers";

/**
 * Google Serper Search API driver (https://serper.dev).
 */
export async function searchWithSerper(
  req: SearchRequest,
  apiKey: string
): Promise<SearchResultItem[]> {
  const endpoint = "https://google.serper.dev/search";
  const num = clampSearchLimit(req.limit);

  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "X-API-KEY": apiKey.trim(),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ q: req.query, num }),
    // A stalled upstream must not hang /v1/search or the admin key check.
    signal: AbortSignal.timeout(8000),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Google Serper API failed (${res.status}): ${errText}`);
  }

  const json = (await res.json()) as any;
  const organic = json.organic || [];

  return organic.slice(0, num).map((item: any) => ({
    title: item.title || "Google Result",
    url: item.link || "",
    content: item.snippet || "",
    engine: "serper",
  }));
}
