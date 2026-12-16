// Secondary search drivers (Firecrawl Search & Exa).

import type { SearchRequest, SearchResultItem } from "@/types/search";
import { postSearchJson } from "./http";
import { clampSearchLimit } from "./providers";

const FIRECRAWL_SEARCH_ENDPOINT = "https://api.firecrawl.dev/v2/search";
const EXA_SEARCH_ENDPOINT = "https://api.exa.ai/search";

export async function searchWithFirecrawl(
  req: SearchRequest,
  apiKey: string,
): Promise<SearchResultItem[]> {
  const payload = await postSearchJson<{ data?: any[] | { web?: any[] }; results?: any[] }>(
    FIRECRAWL_SEARCH_ENDPOINT,
    { query: req.query, limit: clampSearchLimit(req.limit) },
    { Authorization: `Bearer ${apiKey}` },
    "Firecrawl",
  );

  const list = Array.isArray(payload.data)
    ? payload.data
    : Array.isArray(payload.data?.web)
      ? payload.data.web
      : (payload.results ?? []);
  return list.map((entry: any) => ({
    title: entry.title || "Firecrawl Result",
    url: entry.url || "",
    content: entry.description || entry.markdown || entry.content || "",
    engine: "firecrawl",
  }));
}

export async function searchWithExa(
  req: SearchRequest,
  apiKey: string,
): Promise<SearchResultItem[]> {
  const payload = await postSearchJson<{ results?: any[] }>(
    EXA_SEARCH_ENDPOINT,
    { query: req.query, numResults: clampSearchLimit(req.limit), useAutoprompt: true },
    { "x-api-key": apiKey },
    "Exa",
  );

  const list = payload.results ?? [];
  return list.map((entry: any) => ({
    title: entry.title || "Exa Result",
    url: entry.url || "",
    content: entry.text || entry.snippet || "",
    engine: "exa",
  }));
}
