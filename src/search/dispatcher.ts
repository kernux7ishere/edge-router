import { searchWithDuckDuckGo } from "./duckduckgo";
import { searchWithSearXNG } from "./searxng";
import { searchWithTavily } from "./tavily";
import { searchWithSerper } from "./serper";
import { searchWithBrave } from "./brave";
import { getAdminConfig } from "@/admin/store";
import type { SearchRequest, SearchResponse, SearchResultItem } from "@/types/search";
import type { ChatCompletionRequest } from "@/types/openai";
import type { EnvBindings } from "@/types/provider";

/**
 * Dispatches web search with dynamic cascade fallback:
 * 1. Reads preferences and credentials from AdminConfig (KV OMNI_KEYS) and env vars.
 * 2. Supports SearXNG, Serper, Brave, Tavily, Firecrawl, Exa, Context7, Linkup, SearchAPI, YDC,
 *    and universal keyless DuckDuckGo fallback.
 */
export async function dispatchSearch(
  req: SearchRequest,
  env: EnvBindings
): Promise<SearchResponse> {
  const startTime = Date.now();
  const adminCfg = await getAdminConfig(env);
  const searchCfg = adminCfg.searchConfig;

  const requestedProvider = req.provider || searchCfg.activeProvider || "auto";

  let results: SearchResultItem[] = [];
  let usedProvider = requestedProvider;

  // 1. SearXNG
  const searxUrl = searchCfg.searxngUrl?.trim() || env.SEARXNG_URL?.trim();
  if (
    searxUrl &&
    searxUrl.length > 0 &&
    searxUrl.toLowerCase() !== "opcional" &&
    (requestedProvider === "auto" || requestedProvider === "searxng")
  ) {
    try {
      results = await searchWithSearXNG(req, searxUrl);
      usedProvider = "searxng";
    } catch (err) {
      console.warn("SearXNG failed or unavailable, trying next...", err);
    }
  }

  // 2. Google Serper
  const serperKey = searchCfg.serperApiKey?.trim() || (env as any).SERPER_API_KEY?.trim() || env.SERPER_API_KEYS?.split(",")[0]?.trim();
  if (results.length === 0 && serperKey && (requestedProvider === "auto" || requestedProvider === "serper")) {
    try {
      results = await searchWithSerper(req, serperKey);
      usedProvider = "serper";
    } catch (err) {
      console.warn("Google Serper failed:", err);
    }
  }

  // 3. Brave Search
  const braveKey = searchCfg.braveApiKey?.trim() || (env as any).BRAVE_SEARCH_API_KEY?.trim();
  if (results.length === 0 && braveKey && (requestedProvider === "auto" || requestedProvider === "brave")) {
    try {
      results = await searchWithBrave(req, braveKey);
      usedProvider = "brave";
    } catch (err) {
      console.warn("Brave Search failed:", err);
    }
  }

  // 4. Tavily Search
  const tavilyKey = searchCfg.tavilyApiKey?.trim() || env.TAVILY_API_KEYS?.split(",")[0]?.trim();
  if (results.length === 0 && tavilyKey && (requestedProvider === "auto" || requestedProvider === "tavily")) {
    try {
      results = await searchWithTavily(req, tavilyKey);
      usedProvider = "tavily";
    } catch (err) {
      console.warn("Tavily failed:", err);
    }
  }

  // 5. Firecrawl
  const firecrawlKey = searchCfg.firecrawlApiKey?.trim() || env.FIRECRAWL_API_KEY?.trim();
  if (results.length === 0 && firecrawlKey && (requestedProvider === "auto" || requestedProvider === "firecrawl")) {
    try {
      const { searchWithFirecrawl } = await import("./extras");
      results = await searchWithFirecrawl(req, firecrawlKey);
      usedProvider = "firecrawl";
    } catch (err) {
      console.warn("Firecrawl failed:", err);
    }
  }

  // 6. Exa
  const exaKey = searchCfg.exaApiKey?.trim() || env.EXA_API_KEY?.trim();
  if (results.length === 0 && exaKey && (requestedProvider === "auto" || requestedProvider === "exa")) {
    try {
      const { searchWithExa } = await import("./extras");
      results = await searchWithExa(req, exaKey);
      usedProvider = "exa";
    } catch (err) {
      console.warn("Exa failed:", err);
    }
  }

  // 7. Context7
  const context7Key = searchCfg.context7ApiKey?.trim() || env.CONTEXT7_API_KEY?.trim();
  if (results.length === 0 && context7Key && (requestedProvider === "auto" || requestedProvider === "context7")) {
    try {
      const { searchWithContext7 } = await import("./extras");
      results = await searchWithContext7(req, context7Key);
      usedProvider = "context7";
    } catch (err) {
      console.warn("Context7 failed:", err);
    }
  }

  // 8. Linkup
  const linkupKey = searchCfg.linkupApiKey?.trim() || env.LINKUP_API_KEY?.trim();
  if (results.length === 0 && linkupKey && (requestedProvider === "auto" || requestedProvider === "linkup")) {
    try {
      const { searchWithLinkup } = await import("./extras");
      results = await searchWithLinkup(req, linkupKey);
      usedProvider = "linkup";
    } catch (err) {
      console.warn("Linkup failed:", err);
    }
  }

  // 9. SearchAPI
  const searchapiKey = searchCfg.searchapiApiKey?.trim() || env.SEARCHAPI_API_KEY?.trim();
  if (results.length === 0 && searchapiKey && (requestedProvider === "auto" || requestedProvider === "searchapi")) {
    try {
      const { searchWithSearchAPI } = await import("./extras");
      results = await searchWithSearchAPI(req, searchapiKey);
      usedProvider = "searchapi";
    } catch (err) {
      console.warn("SearchAPI failed:", err);
    }
  }

  // 10. You.com (YDC)
  const ydcKey = searchCfg.ydcApiKey?.trim() || env.YDC_API_KEY?.trim();
  if (results.length === 0 && ydcKey && (requestedProvider === "auto" || requestedProvider === "ydc")) {
    try {
      const { searchWithYDC } = await import("./extras");
      results = await searchWithYDC(req, ydcKey);
      usedProvider = "ydc";
    } catch (err) {
      console.warn("YDC failed:", err);
    }
  }

  // 11. DuckDuckGo universal keyless fallback
  if (results.length === 0) {
    try {
      results = await searchWithDuckDuckGo(req);
      usedProvider = "duckduckgo";
    } catch (err) {
      console.warn("DuckDuckGo failed:", err);
    }
  }

  const tookMs = Date.now() - startTime;

  return {
    query: req.query,
    provider: usedProvider,
    took_ms: tookMs,
    results,
    total_results: results.length,
  };
}

/**
 * Injects real-time web search context into a Chat Completion request (RAG).
 */
export async function augmentRequestWithWebSearch(
  request: ChatCompletionRequest,
  env: EnvBindings
): Promise<ChatCompletionRequest> {
  if (!request.enable_search) return request;

  const userMessages = request.messages.filter((m) => m.role === "user");
  const lastUserMsg = userMessages[userMessages.length - 1];
  if (!lastUserMsg) return request;

  const query =
    typeof lastUserMsg.content === "string"
      ? lastUserMsg.content
      : JSON.stringify(lastUserMsg.content);

  const searchRes = await dispatchSearch({ query, limit: 4, provider: request.search_provider as any }, env);
  if (searchRes.results.length === 0) return request;

  let ragContext = "\n\n--- REAL-TIME WEB SEARCH RESULTS ---\n";
  for (const item of searchRes.results) {
    ragContext += `[Source: ${item.title}] (${item.url})\n${item.content}\n\n`;
  }
  ragContext += "------------------------------------\nUse the information above when relevant to answer accurately.";

  const updatedMessages = [...request.messages];
  const systemIdx = updatedMessages.findIndex((m) => m.role === "system");

  if (systemIdx !== -1) {
    const firstSystem = updatedMessages[systemIdx];
    // Replace instead of mutating: `updatedMessages` shares message objects with
    // the caller's request, which may still be used elsewhere.
    updatedMessages[systemIdx] = {
      ...firstSystem,
      content:
        (typeof firstSystem.content === "string"
          ? firstSystem.content
          : JSON.stringify(firstSystem.content)) + ragContext,
    };
  } else {
    updatedMessages.unshift({
      role: "system",
      content: `You are an assistant with real-time web access.${ragContext}`,
    });
  }

  return {
    ...request,
    messages: updatedMessages,
  };
}
