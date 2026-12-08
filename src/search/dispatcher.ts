import { searchWithTavily } from "./tavily";
import { searchWithSerper } from "./serper";
import { searchWithExa, searchWithFirecrawl } from "./extras";
import { getAdminConfigShared } from "@/admin/store";
import {
  SEARCH_PROVIDER_ORDER,
  getSearchProviderDefinition,
} from "@/config/searchProviders";
import {
  clampSearchLimit,
  getSearchProviderBaseUrl,
  getSearchProviderKeys,
  isProviderEnabled,
} from "./providers";
import type { AdminConfig } from "@/admin/store";
import type { SearchRequest, SearchResponse, SearchResultItem } from "@/types/search";
import type { ChatCompletionRequest } from "@/types/openai";
import type { EnvBindings } from "@/types/provider";

type SearchDriver = (
  req: SearchRequest,
  key: string,
  env: EnvBindings,
  cfg: AdminConfig
) => Promise<SearchResultItem[]>;

const SEARCH_DRIVERS: Record<string, SearchDriver> = {
  tavily: (req, key) => searchWithTavily(req, key),
  exa: (req, key) => searchWithExa(req, key),
  firecrawl: (req, key) => searchWithFirecrawl(req, key),
  serper: (req, key) => searchWithSerper(req, key),
};

/** The id of an explicitly requested search provider, or `null` for auto. */
export function requestedSearchProvider(requested: string | undefined): string | null {
  const requestedId = (requested || "auto").trim().toLowerCase();
  if (!requestedId || requestedId === "auto") return null;
  return requestedId;
}

/**
 * Why an explicit `provider` cannot be served, or `null` when it can.
 * An unknown provider used to fall back to the auto cascade silently, which
 * answered with results from a different engine than the caller asked for.
 */
export function invalidSearchProvider(requested: string | undefined): Response | null {
  const requestedId = requestedSearchProvider(requested);
  if (!requestedId) return null;
  const definition = getSearchProviderDefinition(requestedId);
  if (definition && definition.category === "search") return null;
  return Response.json(
    {
      error: {
        message: `Unknown search provider "${requestedId}". Use one of: ${SEARCH_PROVIDER_ORDER.join(", ")}, or omit "provider" for auto.`,
        type: "invalid_request_error",
        code: "unknown_search_provider",
      },
    },
    { status: 400 },
  );
}

function normalizeProviderOrder(requested: string | undefined): string[] {
  const requestedId = requestedSearchProvider(requested);
  if (!requestedId) return SEARCH_PROVIDER_ORDER;
  // Callers validate first (`invalidSearchProvider`); keep a defensive auto.
  if (invalidSearchProvider(requestedId)) return SEARCH_PROVIDER_ORDER;

  // Explicit provider first, then the remaining cascade as a fallback.
  return [requestedId, ...SEARCH_PROVIDER_ORDER.filter((id) => id !== requestedId)];
}

/** Longest text of the last user message used as a search query. */
export const SEARCH_QUERY_MAX_CHARS = 400;
/** Char budget of the web-search context injected into a chat request. */
export const SEARCH_CONTEXT_MAX_CHARS = 6_000;
/** Longest single result snippet injected. */
export const SEARCH_RESULT_MAX_CHARS = 1_500;



async function runProvider(
  providerId: string,
  req: SearchRequest,
  env: EnvBindings,
  cfg: AdminConfig
): Promise<SearchResultItem[] | null> {
  if (!isProviderEnabled(cfg, providerId)) return null;

  const driver = SEARCH_DRIVERS[providerId];
  if (!driver) return null;
  // Every driver sees a bounded limit (Tavily/Firecrawl/Exa used to pass it raw).
  req = { ...req, limit: clampSearchLimit(req.limit) };

  const definition = getSearchProviderDefinition(providerId);
  if (!definition) return null;

  if (!definition.requiresKey) {
    return driver(req, "", env, cfg);
  }

  const keys = await getSearchProviderKeys(env, cfg, providerId);
  if (keys.length === 0) return null;

  let lastError: unknown = null;
  for (const key of keys.slice(0, 3)) {
    try {
      return await driver(req, key, env, cfg);
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError ?? new Error(`${providerId} failed`);
}

/**
 * Dispatches web search with dynamic cascade fallback.
 *
 * Credentials and enabled/disabled state come from the provider store
 * (AdminConfig `providerStates`) just like LLM providers. Legacy
 * `searchConfig.*ApiKey` values are still honoured as a fallback.
 */
export async function dispatchSearch(
  req: SearchRequest,
  env: EnvBindings
): Promise<SearchResponse> {
  const startTime = Date.now();
  // An unknown explicit provider is an error, not a silent fallback to auto.
  const unknownProvider = invalidSearchProvider(req.provider);
  if (unknownProvider) {
    const message = `Unknown search provider "${String(req.provider)}". Use one of: ${SEARCH_PROVIDER_ORDER.join(", ")}, or omit "provider" for auto.`;
    return {
      query: req.query,
      provider: String(req.provider),
      took_ms: 0,
      results: [],
      total_results: 0,
      all_failed: true,
      invalid_provider: true,
      errors: [{ provider: String(req.provider), error: message }],
      error: message,
    };
  }
  const adminCfg = await getAdminConfigShared(env);
  const requested = req.provider || adminCfg.searchConfig?.activeProvider || "auto";
  const order = normalizeProviderOrder(requested);

  let results: SearchResultItem[] = [];
  let usedProvider = (requested || "auto").toLowerCase();

  // P1-S15: a failing provider used to be logged and dropped, so an outage of
  // every engine answered 200 with an empty list (indistinguishable from "no
  // matches"). Failures are collected and surfaced now.
  const errors: Array<{ provider: string; error: string }> = [];
  let answered = false;
  let attempted = 0;

  for (const providerId of order) {
    if (results.length > 0) break;

    try {
      const providerResults = await runProvider(providerId, req, env, adminCfg);
      if (providerResults === null) continue; // disabled / no key: not attempted
      attempted++;
      if (providerResults.length > 0) {
        results = providerResults;
        usedProvider = providerId;
        answered = true;
      }
    } catch (err) {
      attempted++;
      const message = err instanceof Error ? err.message : String(err);
      errors.push({ provider: providerId, error: message });
      console.warn(`[search] ${providerId} failed:`, err);
    }
  }

  const tookMs = Date.now() - startTime;
  const allFailed = !answered && errors.length > 0 && errors.length >= attempted;
  const response: SearchResponse = {
    query: req.query,
    provider: usedProvider,
    took_ms: tookMs,
    results,
    total_results: results.length,
  };
  if (allFailed) {
    response.all_failed = true;
    response.errors = errors;
    // A provider that answered with zero results still proves the search ran;
    // when none did, say so explicitly in the body.
    response.error = `All search providers failed: ${errors.map((e) => `${e.provider}: ${e.error}`).join("; ")}`;
  } else if (errors.length > 0) {
    response.errors = errors;
  }
  return response;
}

/**
 * The HTTP answer for a dispatch result: 400 when the requested provider does
 * not exist, 502 when every provider failed (P1-S15) — so a caller/monitor can
 * tell an outage apart from "no results".
 */
export function searchResponseStatus(result: SearchResponse): Response {
  // An unknown explicit provider is a client error (400), not an outage (502).
  const status = result.invalid_provider ? 400 : result.all_failed ? 502 : 200;
  return Response.json(result, { status });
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

  // The search engine and the injected context are bounded: a long prompt is
  // truncated to a query, and each result / the whole block to a char budget
  // (it is injected into every provider call, i.e. billed as input tokens).
  const rawQuery =
    typeof lastUserMsg.content === "string"
      ? lastUserMsg.content
      : JSON.stringify(lastUserMsg.content);
  const query = rawQuery.replace(/\s+/g, " ").trim().slice(0, SEARCH_QUERY_MAX_CHARS);

  const searchRes = await dispatchSearch({ query, limit: 4, provider: request.search_provider as any }, env);
  if (searchRes.results.length === 0) return request;

  let ragContext = "\n\n--- REAL-TIME WEB SEARCH RESULTS ---\n";
  let remaining = SEARCH_CONTEXT_MAX_CHARS;
  for (const item of searchRes.results) {
    if (remaining <= 0) break;
    const snippet = String(item.content || "").slice(0, SEARCH_RESULT_MAX_CHARS);
    const block = `[Source: ${String(item.title || "").slice(0, 120)}] (${item.url})\n${snippet}\n\n`;
    const take = block.slice(0, remaining);
    ragContext += take;
    remaining -= take.length;
  }
  if (remaining > 0) {
    ragContext += "------------------------------------\nUse the information above when relevant to answer accurately.";
  }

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
