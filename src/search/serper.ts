// Google Serper search driver (https://serper.dev).

import type { SearchRequest, SearchResultItem } from "@/types/search";
import { postSearchJson } from "./http";
import { clampSearchLimit } from "./providers";

const SERPER_ENDPOINT = "https://google.serper.dev/search";

type SerperResponse = {
  organic?: Array<{ title?: string; link?: string; snippet?: string }>;
};

export async function searchWithSerper(
  req: SearchRequest,
  apiKey: string,
): Promise<SearchResultItem[]> {
  const num = clampSearchLimit(req.limit);
  const data = await postSearchJson<SerperResponse>(
    SERPER_ENDPOINT,
    { q: req.query, num },
    { "X-API-KEY": apiKey.trim() },
    "Google Serper",
    true,
  );

  const organic = Array.isArray(data.organic) ? data.organic : [];
  const limit = Math.min(organic.length, num);
  const out = new Array<SearchResultItem>(limit);
  for (let i = 0; i < limit; i++) {
    const item = organic[i];
    out[i] = {
      title: item.title || "Google Result",
      url: item.link || "",
      content: item.snippet || "",
      engine: "serper",
    };
  }
  return out;
}
