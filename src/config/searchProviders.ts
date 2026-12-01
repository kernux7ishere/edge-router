/**
 * Search & Web-Fetch provider registry.
 *
 * Search providers are exposed through the same admin surface as LLM
 * providers (credentials, enable/disable, proxy overrides, …). They are
 * intentionally kept out of PROVIDER_REGISTRY so they never appear in the
 * model catalog or the chat cascade.
 *
 * IDs match the legacy `searchConfig` engine names (`serper`, `tavily`, …) so
 * existing keys and `/v1/search` requests keep working without translation.
 */

export type SearchProviderCategory = "search" | "fetch";
/** Provider may serve more than one role (e.g. Firecrawl does search AND fetch). */
export type SearchProviderRole = SearchProviderCategory;

export interface SearchProviderDefinition {
  id: string;
  name: string;
  /**
   * Single-role category kept for backward compatibility. It mirrors
   * `roles[0]` and must never be the source of truth for multi-role
   * providers — read `roles` instead.
   */
  category: SearchProviderCategory;
  /** Every role the provider can serve (source of truth). */
  roles: SearchProviderRole[];
  description: string;
  authType: "apikey" | "native-binding";
  /** API key required before the provider can be used. */
  requiresKey: boolean;
  /** Provider accepts an API key (even when it also works keyless). */
  supportsApiKey: boolean;
  /** Provider needs a URL (e.g. a self-hosted instance). */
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
  tavily: {
    id: "tavily",
    name: "Tavily",
    category: "search",
    roles: ["search"],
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
  exa: {
    id: "exa",
    name: "Exa",
    category: "search",
    roles: ["search"],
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
  firecrawl: {
    id: "firecrawl",
    name: "Firecrawl",
    category: "search",
    roles: ["search", "fetch"],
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
  serper: {
    id: "serper",
    name: "Google Serper",
    category: "search",
    roles: ["search"],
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
  "jina-reader": {
    id: "jina-reader",
    name: "Jina Reader",
    category: "fetch",
    roles: ["fetch"],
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

/** Cascade order used when `provider` is `auto`. */
export const SEARCH_PROVIDER_ORDER = ["tavily", "exa", "firecrawl", "serper"];

export const FETCH_PROVIDER_ORDER: Array<"jina-reader" | "firecrawl"> = ["jina-reader", "firecrawl"];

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

/**
 * Roles for a provider. Falls back to the legacy single `category` for any
 * definition that predates the multi-role registry.
 */
export function getSearchProviderRoles(
  definition: Partial<Pick<SearchProviderDefinition, "roles" | "category">>
): SearchProviderRole[] {
  if (definition.roles && definition.roles.length > 0) return definition.roles;
  return definition.category ? [definition.category] : [];
}

/** True when the provider serves the given role (e.g. `hasSearchProviderRole(id, "fetch")`). */
export function hasSearchProviderRole(providerId: string, role: SearchProviderRole): boolean {
  const definition = getSearchProviderDefinition(providerId);
  return definition ? getSearchProviderRoles(definition).includes(role) : false;
}
