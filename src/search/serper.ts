import type { SearchRequest, SearchResultItem } from "@/types/search";
import { sendJsonPost } from "./http";
import { clampSearchLimit } from "./providers";

interface SerperOrganicItem {
  title?: string;
  link?: string;
  snippet?: string;
}

interface SerperPayload {
  organic?: SerperOrganicItem[];
}

export async function searchWithSerper(
  request: SearchRequest,
  token: string,
): Promise<SearchResultItem[]> {
  const maxItems = clampSearchLimit(request.limit);
  const payload = await sendJsonPost<SerperPayload>({
    url: "https://google.serper.dev/search",
    label: "Google Serper",
    withBodyOnError: true,
    headers: { "X-API-KEY": token.trim() },
    body: { q: request.query, num: maxItems },
  });

  const rows = Array.isArray(payload.organic) ? payload.organic.slice(0, maxItems) : [];
  return rows.map((row) => ({
    title: row.title || "Google Result",
    url: row.link || "",
    content: row.snippet || "",
    engine: "serper",
  }));
}
