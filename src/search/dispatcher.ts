// Multi-engine web search dispatcher and chat RAG context injector.

import { searchWithTavilyDetailed } from "./tavily";
import { searchWithSerper } from "./serper";
import { searchWithExa, searchWithFirecrawl } from "./extras";
import { getAdminConfigShared, type AdminConfig } from "@/admin/store";
import { SEARCH_PROVIDER_ORDER, getSearchProviderDefinition } from "@/config/searchProviders";
import { clampSearchLimit, getSearchProviderKeys, isProviderEnabled } from "./providers";
import type { SearchRequest, SearchResponse, SearchResultItem } from "@/types/search";
import type { ChatCompletionRequest } from "@/types/openai";
import type { EnvBindings } from "@/types/provider";

export const SEARCH_QUERY_MAX_CHARS = 400;
export const SEARCH_CONTEXT_MAX_CHARS = 6_000;
export const SEARCH_RESULT_MAX_CHARS = 1_500;

const MAX_KEYS_PER_PROVIDER = 3;
const COLLAPSE_WS_RE = /\s+/g;

type SearchDriverResult = SearchResultItem[] | { results: SearchResultItem[]; answer?: string };

type SearchDriverFn = (
  req: SearchRequest,
  apiKey: string,
  env: EnvBindings,
  cfg: AdminConfig,
) => Promise<SearchDriverResult>;

const DRIVERS: Readonly<Record<string, SearchDriverFn>> = {
  tavily: (req, key) => searchWithTavilyDetailed(req, key),
  exa: (req, key) => searchWithExa(req, key),
  firecrawl: (req, key) => searchWithFirecrawl(req, key),
  serper: (req, key) => searchWithSerper(req, key),
};

function unknownProviderMessage(providerName: string): string {
  return `Unknown search provider "${providerName}". Use one of: ${SEARCH_PROVIDER_ORDER.join(", ")}, or omit "provider" for auto.`;
}

export function requestedSearchProvider(requested: string | undefined): string | null {
  const normalized = (requested || "auto").trim().toLowerCase();
  return !normalized || normalized === "auto" ? null : normalized;
}

export function invalidSearchProvider(requested: string | undefined): Response | null {
  const target = requestedSearchProvider(requested);
  if (!target) return null;
  const def = getSearchProviderDefinition(target);
  if (def && def.category === "search") return null;

  return Response.json(
    {
      error: {
        message: unknownProviderMessage(target),
        type: "invalid_request_error",
        code: "unknown_search_provider",
      },
    },
    { status: 400 },
  );
}

export function normalizeSearchOrder(configured?: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of configured || []) {
    const id = String(raw || "").trim().toLowerCase();
    if (!SEARCH_PROVIDER_ORDER.includes(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  for (const id of SEARCH_PROVIDER_ORDER) {
    if (!seen.has(id)) out.push(id);
  }
  return out;
}

function resolveCascadeOrder(
  requested: string | undefined,
  cfg?: AdminConfig,
  explicitRequest?: boolean,
): string[] {
  const baseOrder = normalizeSearchOrder(cfg?.searchConfig?.searchOrder);
  const disabledSet = new Set(
    (cfg?.searchConfig?.disabledSearchProviders || []).map((id) => String(id || "").trim().toLowerCase()),
  );
  const filteredBase = baseOrder.filter((id) => !disabledSet.has(id));
  const target = requestedSearchProvider(requested);
  if (!target || invalidSearchProvider(target)) return filteredBase;
  if (explicitRequest) {
    return [target, ...filteredBase.filter((id) => id !== target)];
  }
  return [target, ...filteredBase.filter((id) => id !== target)];
}

async function executeSearchEngine(
  providerId: string,
  req: SearchRequest,
  env: EnvBindings,
  cfg: AdminConfig,
): Promise<{ results: SearchResultItem[]; answer?: string } | null> {
  if (!isProviderEnabled(cfg, providerId)) return null;

  const driver = DRIVERS[providerId];
  const def = getSearchProviderDefinition(providerId);
  if (!driver || !def) return null;

  const limit = clampSearchLimit(req.limit);
  const boundedReq: SearchRequest = { ...req, limit };
  const normalizeOutcome = (raw: SearchDriverResult) =>
    Array.isArray(raw)
      ? { results: raw.slice(0, limit) }
      : { results: raw.results.slice(0, limit), ...(raw.answer ? { answer: raw.answer } : {}) };

  if (!def.requiresKey) {
    return normalizeOutcome(await driver(boundedReq, "", env, cfg));
  }

  const keys = await getSearchProviderKeys(env, cfg, providerId);
  if (keys.length === 0) return null;

  const cap = Math.min(keys.length, MAX_KEYS_PER_PROVIDER);
  let lastErr: unknown = null;
  for (let i = 0; i < cap; i++) {
    try {
      return normalizeOutcome(await driver(boundedReq, keys[i], env, cfg));
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr ?? new Error(`${providerId} failed`);
}

export async function dispatchSearch(
  req: SearchRequest,
  env: EnvBindings,
): Promise<SearchResponse> {
  const startedAt = Date.now();
  if (invalidSearchProvider(req.provider)) {
    const requestedLabel = String(req.provider);
    const msg = unknownProviderMessage(requestedLabel);
    return {
      query: req.query,
      provider: requestedLabel,
      took_ms: 0,
      results: [],
      total_results: 0,
      all_failed: true,
      invalid_provider: true,
      errors: [{ provider: requestedLabel, error: msg }],
      error: msg,
    };
  }

  const adminCfg = await getAdminConfigShared(env);
  const preferred = req.provider || adminCfg.searchConfig?.activeProvider || "auto";
  const order = resolveCascadeOrder(preferred, adminCfg, Boolean(req.provider));

  let results: SearchResultItem[] = [];
  let answer: string | undefined;
  let activeProvider = preferred.toLowerCase();
  const failures: Array<{ provider: string; error: string }> = [];
  let succeeded = false;
  let attempts = 0;

  for (let i = 0; i < order.length; i++) {
    const engineId = order[i];
    try {
      const outcome = await executeSearchEngine(engineId, req, env, adminCfg);
      if (outcome === null) continue;
      attempts++;
      if (outcome.results.length > 0) {
        results = outcome.results;
        answer = outcome.answer;
        activeProvider = engineId;
        succeeded = true;
        break;
      }
    } catch (err) {
      attempts++;
      const message = err instanceof Error ? err.message : String(err);
      failures.push({ provider: engineId, error: message });
      console.warn(`[search] ${engineId} failed:`, err);
    }
  }

  const allFailed = !succeeded && failures.length > 0 && failures.length >= attempts;
  const response: SearchResponse = {
    query: req.query,
    provider: activeProvider,
    took_ms: Date.now() - startedAt,
    results,
    total_results: results.length,
    ...(answer ? { answer } : {}),
  };

  if (failures.length > 0) response.errors = failures;
  if (allFailed) {
    response.all_failed = true;
    response.error = `All search providers failed: ${failures.map((f) => `${f.provider}: ${f.error}`).join("; ")}`;
  }
  return response;
}

export function searchResponseStatus(result: SearchResponse): Response {
  const status = result.invalid_provider ? 400 : result.all_failed ? 502 : 200;
  return Response.json(result, { status });
}

export async function augmentRequestWithWebSearch(
  request: ChatCompletionRequest,
  env: EnvBindings,
): Promise<ChatCompletionRequest> {
  if (!request.enable_search) return request;

  // Scan backwards to avoid allocating a filtered copy of all messages.
  let lastUserContent: ChatCompletionRequest["messages"][number]["content"] | undefined;
  for (let i = request.messages.length - 1; i >= 0; i--) {
    if (request.messages[i].role === "user") {
      lastUserContent = request.messages[i].content;
      break;
    }
  }
  if (lastUserContent === undefined) return request;

  const rawText =
    typeof lastUserContent === "string" ? lastUserContent : JSON.stringify(lastUserContent);
  const query = rawText.replace(COLLAPSE_WS_RE, " ").trim().slice(0, SEARCH_QUERY_MAX_CHARS);

  const searchRes = await dispatchSearch(
    { query, limit: 4, provider: request.search_provider as SearchRequest["provider"] },
    env,
  );
  if (searchRes.results.length === 0) return request;

  const sections: string[] = ["\n\n--- REAL-TIME WEB SEARCH RESULTS ---\n"];
  let budget = SEARCH_CONTEXT_MAX_CHARS;
  for (let i = 0; i < searchRes.results.length && budget > 0; i++) {
    const hit = searchRes.results[i];
    const snippet = String(hit.content || "").slice(0, SEARCH_RESULT_MAX_CHARS);
    const title = String(hit.title || "").slice(0, 120);
    const chunk = `[Source: ${title}] (${hit.url})\n${snippet}\n\n`.slice(0, budget);
    sections.push(chunk);
    budget -= chunk.length;
  }
  if (budget > 0) {
    sections.push("------------------------------------\nUse the information above when relevant to answer accurately.");
  }
  const ragBlock = sections.join("");

  const messages = request.messages.slice();
  const sysIdx = messages.findIndex((m) => m.role === "system");
  if (sysIdx !== -1) {
    const existing = messages[sysIdx];
    const baseText = typeof existing.content === "string" ? existing.content : JSON.stringify(existing.content);
    messages[sysIdx] = { ...existing, content: baseText + ragBlock };
  } else {
    messages.unshift({
      role: "system",
      content: `You are an assistant with real-time web access.${ragBlock}`,
    });
  }

  return { ...request, messages };
}
