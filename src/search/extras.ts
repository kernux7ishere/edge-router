import type { SearchRequest, SearchResultItem } from "@/types/search";
import { clampSearchLimit } from "./providers";

export async function searchWithFirecrawl(req: SearchRequest, apiKey: string): Promise<SearchResultItem[]> {
  const res = await fetch("https://api.firecrawl.dev/v1/search", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ query: req.query, limit: clampSearchLimit(req.limit) }),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error("Firecrawl HTTP " + res.status);
  const data = (await res.json()) as any;
  return (data.data || data.results || []).map((r: any) => ({
    title: r.title || "Firecrawl Result",
    url: r.url || "",
    content: r.description || r.markdown || r.content || "",
    engine: "firecrawl",
  }));
}

export async function searchWithExa(req: SearchRequest, apiKey: string): Promise<SearchResultItem[]> {
  const res = await fetch("https://api.exa.ai/search", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": apiKey },
    body: JSON.stringify({ query: req.query, numResults: clampSearchLimit(req.limit), useAutoprompt: true }),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error("Exa HTTP " + res.status);
  const data = (await res.json()) as any;
  return (data.results || []).map((r: any) => ({
    title: r.title || "Exa Result",
    url: r.url || "",
    content: r.text || r.snippet || "",
    engine: "exa",
  }));
}
