/**
 * Search & Web-Fetch provider registry.
 *
 * Search providers are exposed through the same admin surface as LLM
 * providers (credentials, enable/disable, proxy overrides, …). They are
 * intentionally kept out of PROVIDER_REGISTRY so they never appear in the
 * model catalog or the chat cascade.
 *
 * IDs match the legacy `searchConfig` engine names (`serper`, `brave`, …) so
 * existing keys and `/v1/search` requests keep working without translation.
 */

export type SearchProviderCategory = "search" | "fetch";

export interface SearchProviderDefinition {
  id: string;
  name: string;
  category: SearchProviderCategory;
  description: string;
  authType: "apikey" | "native-binding";
  /** API key required before the provider can be used. */
  requiresKey: boolean;
  /** Provider accepts an API key (even when it also works keyless). */
  supportsApiKey: boolean;
  /** Provider needs a URL (e.g. a self-hosted SearXNG instance). */
  requiresUrl?: boolean;
  /** Endpoint shown as the provider default. */
  defaultBaseUrl?: string;
  website?: string;
  apiKeyUrl?: string;
  signupUrl?: string;
  notice?: string;
  /** Environment variables checked, in order, when no stored key exists. */
  envKeys?: string[];
}

export const SEARCH_PROVIDERS: Record<string, SearchProviderDefinition> = {
  searxng: {
    id: "searxng",
    name: "SearXNG",
    category: "search",
    description: "Self-hosted meta-search engine. Point it at your own instance URL.",
    authType: "native-binding",
    requiresKey: false,
    supportsApiKey: false,
    requiresUrl: true,
    defaultBaseUrl: "",
    website: "https://docs.searxng.org",
    signupUrl: "https://docs.searxng.org/admin/installation.html",
    notice: "Set the instance URL, e.g. https://searx.example.com",
  },
  serper: {
    id: "serper",
    name: "Google Serper",
    category: "search",
    description: "Google Search results via the Serper API.",
    authType: "apikey",
    requiresKey: true,
    supportsApiKey: true,
    defaultBaseUrl: "https://google.serper.dev",
    website: "https://serper.dev",
    apiKeyUrl: "https://serper.dev/api-key",
    signupUrl: "https://serper.dev",
    envKeys: ["SERPER_API_KEYS", "SERPER_API_KEY"],
  },
  brave: {
    id: "brave",
    name: "Brave Search",
    category: "search",
    description: "Independent Brave Search web index.",
    authType: "apikey",
    requiresKey: true,
    supportsApiKey: true,
    defaultBaseUrl: "https://api.search.brave.com/res/v1",
    website: "https://brave.com/search/api/",
    apiKeyUrl: "https://api.search.brave.com/app/keys",
    signupUrl: "https://brave.com/search/api/",
    envKeys: ["BRAVE_SEARCH_API_KEY", "BRAVE_API_KEY"],
  },
  tavily: {
    id: "tavily",
    name: "Tavily",
    category: "search",
    description: "AI-oriented web search with optional answer summaries.",
    authType: "apikey",
    requiresKey: true,
    supportsApiKey: true,
    defaultBaseUrl: "https://api.tavily.com",
    website: "https://tavily.com",
    apiKeyUrl: "https://app.tavily.com/home",
    signupUrl: "https://tavily.com",
    envKeys: ["TAVILY_API_KEYS", "TAVILY_API_KEY"],
  },
  firecrawl: {
    id: "firecrawl",
    name: "Firecrawl",
    category: "search",
    description: "Web search and crawling powered by Firecrawl.",
    authType: "apikey",
    requiresKey: true,
    supportsApiKey: true,
    defaultBaseUrl: "https://api.firecrawl.dev",
    website: "https://firecrawl.dev",
    apiKeyUrl: "https://www.firecrawl.dev/app/api-keys",
    signupUrl: "https://firecrawl.dev",
    envKeys: ["FIRECRAWL_API_KEYS", "FIRECRAWL_API_KEY"],
  },
  exa: {
    id: "exa",
    name: "Exa",
    category: "search",
    description: "Neural search over a semantic web index.",
    authType: "apikey",
    requiresKey: true,
    supportsApiKey: true,
    defaultBaseUrl: "https://api.exa.ai",
    website: "https://exa.ai",
    apiKeyUrl: "https://dashboard.exa.ai/api-keys",
    signupUrl: "https://exa.ai",
    envKeys: ["EXA_API_KEY"],
  },
  context7: {
    id: "context7",
    name: "Context7",
    category: "search",
    description: "Documentation and code-context search.",
    authType: "apikey",
    requiresKey: true,
    supportsApiKey: true,
    defaultBaseUrl: "https://context7.ai",
    website: "https://context7.com",
    apiKeyUrl: "https://context7.com/dashboard",
    signupUrl: "https://context7.com",
    envKeys: ["CONTEXT7_API_KEY"],
  },
  linkup: {
    id: "linkup",
    name: "Linkup",
    category: "search",
    description: "Web search API with clean, source-backed results.",
    authType: "apikey",
    requiresKey: true,
    supportsApiKey: true,
    defaultBaseUrl: "https://api.linkup.so",
    website: "https://linkup.so",
    apiKeyUrl: "https://app.linkup.so/api-keys",
    signupUrl: "https://linkup.so",
    envKeys: ["LINKUP_API_KEY"],
  },
  searchapi: {
    id: "searchapi",
    name: "SearchAPI",
    category: "search",
    description: "Google SERP results through SearchAPI.io.",
    authType: "apikey",
    requiresKey: true,
    supportsApiKey: true,
    defaultBaseUrl: "https://www.searchapi.io",
    website: "https://www.searchapi.io",
    apiKeyUrl: "https://www.searchapi.io/dashboard",
    signupUrl: "https://www.searchapi.io",
    envKeys: ["SEARCHAPI_API_KEY"],
  },
  ydc: {
    id: "ydc",
    name: "You.com (YDC)",
    category: "search",
    description: "You.com search index.",
    authType: "apikey",
    requiresKey: true,
    supportsApiKey: true,
    defaultBaseUrl: "https://api.ydc-index.io",
    website: "https://you.com",
    apiKeyUrl: "https://api.you.com",
    signupUrl: "https://you.com",
    envKeys: ["YDC_API_KEY"],
  },
  duckduckgo: {
    id: "duckduckgo",
    name: "DuckDuckGo",
    category: "search",
    description: "Keyless universal fallback used when no other engine is configured.",
    authType: "native-binding",
    requiresKey: false,
    supportsApiKey: false,
    defaultBaseUrl: "https://html.duckduckgo.com",
    website: "https://duckduckgo.com",
    notice: "Keyless. Works as the final fallback for /v1/search.",
  },
  "jina-reader": {
    id: "jina-reader",
    name: "Jina Reader",
    category: "fetch",
    description: "Converts any URL into clean Markdown for /v1/web/fetch and RAG.",
    authType: "native-binding",
    requiresKey: false,
    supportsApiKey: true,
    defaultBaseUrl: "https://r.jina.ai",
    website: "https://jina.ai/reader",
    apiKeyUrl: "https://jina.ai/api-dashboard",
    signupUrl: "https://jina.ai/reader",
    notice: "Works keyless. Add a Jina API key for higher rate limits.",
    envKeys: ["JINA_API_KEY", "JINA_READER_API_KEY"],
  },
};

/** Cascade order used when `provider` is `auto`. Cheap/keyless engines last. */
export const SEARCH_PROVIDER_ORDER = [
  "searxng",
  "serper",
  "brave",
  "tavily",
  "firecrawl",
  "exa",
  "context7",
  "linkup",
  "searchapi",
  "ydc",
  "duckduckgo",
];

export const FETCH_PROVIDER_ORDER = ["jina-reader"];

export function getSearchProviderDefinition(
  providerId: string
): SearchProviderDefinition | null {
  const id = (providerId || "").trim().toLowerCase();
  return SEARCH_PROVIDERS[id] || null;
}

export function listSearchProviderDefinitions(): SearchProviderDefinition[] {
  return Object.values(SEARCH_PROVIDERS);
}

export function isSearchProviderId(providerId: string): boolean {
  return Boolean(SEARCH_PROVIDERS[(providerId || "").trim().toLowerCase()]);
}
