import type { SearchRequest, SearchResultItem } from "@/types/search";
import { sendJsonPost } from "./http";
import { clampSearchLimit } from "./providers";

interface TavilyHit {
  title?: string;
  url: string;
  content?: string;
  score?: number;
}

interface TavilyPayload {
  answer?: string;
  results?: TavilyHit[];
}

export async function searchWithTavily(
  request: SearchRequest,
  token: string,
): Promise<SearchResultItem[]> {
  if (!token) throw new Error("Tavily API key is not configured");

  const payload = await sendJsonPost<TavilyPayload>({
    url: "https://api.tavily.com/search",
    label: "Tavily",
    withBodyOnError: true,
    body: {
      api_key: token,
      query: request.query,
      search_depth: "basic",
      include_answer: true,
      max_results: clampSearchLimit(request.limit),
      include_domains: request.filters?.include_domains,
      exclude_domains: request.filters?.exclude_domains,
    },
  });

  const summaryItem: SearchResultItem[] = payload.answer
    ? [
        {
          title: "Search Summary (Tavily AI)",
          url: "https://tavily.com",
          content: payload.answer,
          engine: "tavily-ai",
        },
      ]
    : [];

  const organicItems: SearchResultItem[] = Array.isArray(payload.results)
    ? payload.results.map((hit) => ({
        title: hit.title || "Result",
        url: hit.url,
        content: hit.content || "",
        score: hit.score,
        engine: "tavily",
      }))
    : [];

  return [...summaryItem, ...organicItems];
}
