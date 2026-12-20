import type { SearchRequest, SearchResultItem } from "@/types/search";
import { sendJsonPost } from "./http";
import { clampSearchLimit } from "./providers";

interface FirecrawlRecord {
  title?: string;
  url?: string;
  description?: string;
  markdown?: string;
  content?: string;
}

interface FirecrawlSearchPayload {
  data?: FirecrawlRecord[] | { web?: FirecrawlRecord[] };
  results?: FirecrawlRecord[];
}

interface ExaRecord {
  title?: string;
  url?: string;
  text?: string;
  snippet?: string;
}

interface ExaSearchPayload {
  results?: ExaRecord[];
}

export async function searchWithFirecrawl(
  request: SearchRequest,
  token: string,
): Promise<SearchResultItem[]> {
  const payload = await sendJsonPost<FirecrawlSearchPayload>({
    url: "https://api.firecrawl.dev/v2/search",
    label: "Firecrawl",
    headers: { Authorization: `Bearer ${token}` },
    body: { query: request.query, limit: clampSearchLimit(request.limit) },
  });

  const records = Array.isArray(payload.data)
    ? payload.data
    : Array.isArray(payload.data?.web)
      ? payload.data.web
      : Array.isArray(payload.results)
        ? payload.results
        : [];

  return records.map((rec) => ({
    title: rec.title || "Firecrawl Result",
    url: rec.url || "",
    content: rec.description || rec.markdown || rec.content || "",
    engine: "firecrawl",
  }));
}

export async function searchWithExa(
  request: SearchRequest,
  token: string,
): Promise<SearchResultItem[]> {
  const payload = await sendJsonPost<ExaSearchPayload>({
    url: "https://api.exa.ai/search",
    label: "Exa",
    headers: { "x-api-key": token },
    body: {
      query: request.query,
      numResults: clampSearchLimit(request.limit),
      useAutoprompt: true,
    },
  });

  const records = Array.isArray(payload.results) ? payload.results : [];
  return records.map((rec) => ({
    title: rec.title || "Exa Result",
    url: rec.url || "",
    content: rec.text || rec.snippet || "",
    engine: "exa",
  }));
}
