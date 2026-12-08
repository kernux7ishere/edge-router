/**
 * Web Search and RAG types (/v1/search and /v1/web/fetch)
 */

export interface SearchRequest {
  query: string;
  provider?:
    | "searxng"
    | "duckduckgo"
    | "tavily"
    | "serper"
    | "auto"
    | "brave"
    | "firecrawl"
    | "exa"
    | "context7"
    | "linkup"
    | "searchapi"
    | "ydc";
  limit?: number;
  search_type?: "web" | "news";
  country?: string;
  language?: string;
  time_range?: "any" | "day" | "week" | "month" | "year";
  filters?: {
    include_domains?: string[];
    exclude_domains?: string[];
  };
}

export interface SearchResultItem {
  title: string;
  url: string;
  content: string;
  snippet?: string;
  published_date?: string;
  score?: number;
  engine?: string;
}

export interface SearchResponse {
  query: string;
  provider: string;
  took_ms: number;
  results: SearchResultItem[];
  total_results: number;
  /** Provider failures, surfaced instead of swallowed (P1-S15). */
  errors?: Array<{ provider: string; error: string }>;
  /**
   * True when every provider that could run failed (or none is configured) and
   * `results` is therefore not an answer: callers must not treat it as "no
   * matches". HTTP responses use status 502 for this case.
   */
  all_failed?: boolean;
  /** Human-readable summary when `all_failed` (otherwise absent). */
  error?: string;
  /** The requested `provider` does not exist (HTTP 400 when dispatched). */
  invalid_provider?: boolean;
}

export interface WebFetchResponse {
  url: string;
  title: string;
  content: string;
  status: number;
  /** The page exceeded the reader's byte cap and `content` is a prefix. */
  truncated?: boolean;
}
