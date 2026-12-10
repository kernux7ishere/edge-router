// Tavily web search driver.

import type { SearchRequest, SearchResultItem } from "@/types/search";
import { postSearchJson } from "./http";
import { clampSearchLimit } from "./providers";

const TAVILY_ENDPOINT = "https://api.tavily.com/search";

type TavilyResponse = {
  answer?: string;
  results?: Array<{ title?: string; url: string; content?: string; score?: number }>;
};

export async function searchWithTavily(
  req: SearchRequest,
  apiKey: string,
): Promise<SearchResultItem[]> {
  if (!apiKey) throw new Error("Tavily API key is not configured");

  const data = await postSearchJson<TavilyResponse>(
    TAVILY_ENDPOINT,
    {
      api_key: apiKey,
      query: req.query,
      search_depth: "basic",
      include_answer: true,
      max_results: clampSearchLimit(req.limit),
      include_domains: req.filters?.include_domains,
      exclude_domains: req.filters?.exclude_domains,
    },
    {},
    "Tavily",
    true,
  );

  const hits: SearchResultItem[] = [];
  if (data.answer) {
    hits.push({
      title: "Search Summary (Tavily AI)",
      url: "https://tavily.com",
      content: data.answer,
      engine: "tavily-ai",
    });
  }

  const rawResults = data.results;
  if (Array.isArray(rawResults)) {
    for (let i = 0; i < rawResults.length; i++) {
      const entry = rawResults[i];
      hits.push({
        title: entry.title || "Result",
        url: entry.url,
        content: entry.content || "",
        score: entry.score,
        engine: "tavily",
      });
    }
  }

  return hits;
}
