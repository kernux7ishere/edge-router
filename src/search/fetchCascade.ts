/**
 * Fetch cascade for POST /v1/web/fetch.
 *
 * Order: Jina Reader (keyless, free, fast) → Firecrawl (JS-rendered pages).
 * Each step respects its provider's enabled switch and usability (Firecrawl
 * needs an API key), and the cascade falls through on errors or empty output.
 *
 * The order is `FETCH_PROVIDER_ORDER` from the provider registry (exported
 * again below as `FETCH_CASCADE_ORDER` for callers that import it from here).
 */

import type { AdminConfig } from "@/admin/store";
import type { EnvBindings } from "@/types/provider";
import type { WebFetchResponse } from "@/types/search";
import { fetchWithJinaReader } from "@/search/jina";
import { fetchWithFirecrawl } from "@/search/firecrawl";
import {
  getSearchProviderBaseUrl,
  getSearchProviderKey,
  isProviderEnabled,
} from "@/search/providers";
import { FETCH_PROVIDER_ORDER } from "@/config/searchProviders";

export type FetchProviderId = "jina-reader" | "firecrawl";

export const FETCH_CASCADE_ORDER: FetchProviderId[] = FETCH_PROVIDER_ORDER;
export const FETCH_DEFAULT_MAX_CHARS = 50_000;
export const FETCH_HARD_MAX_CHARS = 100_000;
export const FETCH_MIN_MAX_CHARS = 1_000;

export function clampFetchMaxChars(requested?: unknown): number {
  if (requested === undefined || requested === null || requested === "") {
    return FETCH_DEFAULT_MAX_CHARS;
  }
  const n = typeof requested === "number" ? requested : Number(requested);
  if (!Number.isFinite(n) || n <= 0) return FETCH_DEFAULT_MAX_CHARS;
  return Math.max(FETCH_MIN_MAX_CHARS, Math.min(FETCH_HARD_MAX_CHARS, Math.floor(n)));
}

function capFetchResponse(response: WebFetchResponse, maxChars: number): WebFetchResponse {
  const originalLength = response.content.length;
  if (originalLength <= maxChars) return response;
  // Prefer breaking cleanly at a newline near the cap.
  const slice = response.content.slice(0, maxChars);
  const lastNewline = slice.lastIndexOf("\n");
  const cut = lastNewline >= maxChars - 500 ? lastNewline : maxChars;
  return {
    ...response,
    content: response.content.slice(0, cut).trimEnd(),
    truncated: true,
    original_length: originalLength,
  };
}

export function normalizeFetchOrder(configured?: string[]): FetchProviderId[] {
  const seen = new Set<FetchProviderId>();
  const out: FetchProviderId[] = [];
  for (const raw of configured || []) {
    const id = String(raw || "").trim().toLowerCase() as FetchProviderId;
    if (!FETCH_CASCADE_ORDER.includes(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  for (const id of FETCH_CASCADE_ORDER) {
    if (!seen.has(id)) out.push(id);
  }
  return out;
}

/**
 * Cascade order for one request: the caller's explicit preference first, then
 * the configured (or default) order. Unknown/absent preferences keep the order.
 */
export function orderFetchProviders(
  preferred?: string,
  configuredOrder?: string[],
): FetchProviderId[] {
  const baseOrder = normalizeFetchOrder(configuredOrder);
  const wanted = (preferred || "").trim().toLowerCase();
  // "auto" / absent: the configured order. A named-but-unknown provider used to
  // silently run the default cascade; the HTTP handler now answers 400.
  if (!wanted || wanted === "auto" || !FETCH_CASCADE_ORDER.includes(wanted as FetchProviderId)) {
    return baseOrder;
  }
  return [
    wanted as FetchProviderId,
    ...baseOrder.filter((id) => id !== wanted),
  ];
}

export interface FetchCascadeResult {
  response: WebFetchResponse;
  provider: FetchProviderId;
  attempts: Array<{ provider: FetchProviderId; error?: string }>;
}

interface PreparedProvider {
  id: FetchProviderId;
  apiKey: string;
  baseUrl: string;
}

/**
 * Resolve which fetch providers are enabled (admin switch) and usable
 * (Firecrawl requires a key) for the current config.
 */
export async function resolveFetchProviders(
  env: EnvBindings,
  cfg: AdminConfig
): Promise<{ enabled: FetchProviderId[]; unusable: Array<{ id: FetchProviderId; reason: string }> }> {
  const enabled: FetchProviderId[] = [];
  const unusable: Array<{ id: FetchProviderId; reason: string }> = [];
  const disabledForFetch = new Set(
    (cfg.searchConfig?.disabledFetchProviders || []).map((id) => String(id || "").trim().toLowerCase()),
  );
  const ordered = normalizeFetchOrder(cfg.searchConfig?.fetchOrder);
  for (const id of ordered) {
    if (!isProviderEnabled(cfg, id)) continue;
    if (disabledForFetch.has(id)) continue;
    if (id === "firecrawl") {
      const apiKey = await getSearchProviderKey(env, cfg, id);
      if (!apiKey) {
        unusable.push({ id, reason: "no API key" });
        continue;
      }
    }
    enabled.push(id);
  }
  return { enabled, unusable };
}

async function runProvider(
  provider: PreparedProvider,
  targetUrl: string
): Promise<WebFetchResponse> {
  const response = provider.id === "firecrawl"
    ? await fetchWithFirecrawl(targetUrl, {
      apiKey: provider.apiKey,
      baseUrl: provider.baseUrl,
      onlyMainContent: true,
    })
    : await fetchWithJinaReader(targetUrl, {
      apiKey: provider.apiKey || undefined,
      baseUrl: provider.baseUrl || undefined,
    });
  if (!response.content?.trim()) throw new Error(`${provider.id} returned an empty page`);
  return response;
}

/**
 * Run the fetch cascade. `enabled`/`unusable` come from `resolveFetchProviders`;
 * callers return the 404-style error when `enabled` is empty.
 */
export async function dispatchFetchCascade(
  env: EnvBindings,
  cfg: AdminConfig,
  targetUrl: string,
  enabled: FetchProviderId[],
  preferred?: string,
  maxChars?: number,
): Promise<FetchCascadeResult> {
  const effectiveCap = clampFetchMaxChars(maxChars);
  const attempts: FetchCascadeResult["attempts"] = [];
  const prepared: PreparedProvider[] = [];
  // A search provider named as the preference cannot scrape pages: the
  // cascade falls through to the fetch providers in that case.
  for (const id of orderFetchProviders(preferred, cfg.searchConfig?.fetchOrder)) {
    if (!enabled.includes(id)) continue;
    prepared.push({
      id,
      apiKey: await getSearchProviderKey(env, cfg, id),
      baseUrl: getSearchProviderBaseUrl(env, cfg, id),
    });
  }

  // The first provider that returns content wins and the rest are not tried,
  // so a successful Jina request never calls Firecrawl.
  for (const provider of prepared) {
    try {
      const response = capFetchResponse(await runProvider(provider, targetUrl), effectiveCap);
      return { response, provider: provider.id, attempts };
    } catch (err) {
      attempts.push({ provider: provider.id, error: err instanceof Error ? err.message : String(err) });
    }
  }

  throw new Error(
    `Web fetch failed for every enabled provider (${attempts.map((entry) => `${entry.provider}: ${entry.error}`).join("; ") || "none"})`
  );
}
