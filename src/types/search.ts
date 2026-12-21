// Contracts for EdgeRouter web search (/v1/search) and page reader (/v1/web/fetch).

export type SearchEngineId =
  | "auto"
  | "tavily"
  | "serper"
  | "firecrawl"
  | "exa"
  | "brave"
  | "searxng"
  | "duckduckgo"
  | "context7"
  | "linkup"
  | "searchapi"
  | "ydc";

export type SearchTimeRange = "any" | "day" | "week" | "month" | "year";

export type SearchDomainFilters = {
  include_domains?: string[];
  exclude_domains?: string[];
};

export type SearchRequest = {
  query: string;
  provider?: SearchEngineId;
  limit?: number;
  search_type?: "web" | "news";
  /** Alias for search_type accepted by clients (validated to web | news). */
  type?: string;
  country?: string;
  language?: string;
  time_range?: SearchTimeRange;
  filters?: SearchDomainFilters;
};

export type SearchResultItem = {
  title: string;
  url: string;
  content: string;
  snippet?: string;
  published_date?: string;
  score?: number;
  engine?: string;
};

export type SearchProviderFailure = {
  provider: string;
  error: string;
};

export type SearchResponse = {
  query: string;
  provider: string;
  took_ms: number;
  results: SearchResultItem[];
  total_results: number;
  /** Optional AI-generated summary (e.g. from Tavily) kept separate from results[]. */
  answer?: string;
  /** Surfaces per-engine failures instead of silently swallowing them. */
  errors?: SearchProviderFailure[];
  /** Set when no engine succeeded (HTTP 502); distinguishes failure from empty hits. */
  all_failed?: boolean;
  /** Summary text populated when `all_failed` is true. */
  error?: string;
  /** Set when caller requested an unrecognized provider name (HTTP 400). */
  invalid_provider?: boolean;
};

export type WebFetchResponse = {
  url: string;
  title: string;
  content: string;
  status: number;
  /** True when the reader trimmed content to stay within its char/byte budget. */
  truncated?: boolean;
  /** Original character length prior to truncation (set when truncated is true). */
  original_length?: number;
};
