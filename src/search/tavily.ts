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

export interface TavilySearchOutcome {
  results: SearchResultItem[];
  answer?: string;
}

export async function searchWithTavilyDetailed(
  request: SearchRequest,
  token: string,
): Promise<TavilySearchOutcome> {
  if (!token) throw new Error("Tavily API key is not configured");
  const limit = clampSearchLimit(request.limit);
  const topic = (request.type ?? request.search_type) === "news" ? "news" : "general";

  const payload = await sendJsonPost<TavilyPayload>({
    url: "https://api.tavily.com/search",
    label: "Tavily",
    withBodyOnError: true,
    body: {
      api_key: token,
      query: request.query,
      topic,
      search_depth: "basic",
      include_answer: true,
      max_results: limit,
      include_domains: request.filters?.include_domains,
      exclude_domains: request.filters?.exclude_domains,
    },
  });

  const organicItems: SearchResultItem[] = Array.isArray(payload.results)
    ? payload.results.slice(0, limit).map((hit) => ({
        title: hit.title || "Result",
        url: hit.url,
        content: hit.content || "",
        score: hit.score,
        engine: "tavily",
      }))
    : [];

  return {
    results: organicItems,
    ...(typeof payload.answer === "string" && payload.answer.trim()
      ? { answer: payload.answer.trim() }
      : {}),
  };
}

export async function searchWithTavily(
  request: SearchRequest,
  token: string,
): Promise<SearchResultItem[]> {
  const { results } = await searchWithTavilyDetailed(request, token);
  return results;
}
