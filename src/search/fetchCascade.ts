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

/**
 * Cascade order for one request: the caller's explicit preference first, then
 * the default order (mirrors `normalizeProviderOrder` in the search dispatcher).
 * Unknown/absent preferences keep the default order.
 */
export function orderFetchProviders(preferred?: string): FetchProviderId[] {
  const wanted = (preferred || "").trim().toLowerCase();
  // "auto" / absent: the default order. A named-but-unknown provider used to
  // silently run the default cascade; the HTTP handler now answers 400.
  if (!wanted || wanted === "auto" || !FETCH_CASCADE_ORDER.includes(wanted as FetchProviderId)) {
    return [...FETCH_CASCADE_ORDER];
  }
  return [
    wanted as FetchProviderId,
    ...FETCH_CASCADE_ORDER.filter((id) => id !== wanted),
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
  for (const id of FETCH_CASCADE_ORDER) {
    if (!isProviderEnabled(cfg, id)) continue;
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
  preferred?: string
): Promise<FetchCascadeResult> {
  const attempts: FetchCascadeResult["attempts"] = [];
  const prepared: PreparedProvider[] = [];
  // A search provider named as the preference cannot scrape pages: the
  // cascade falls through to the fetch providers in that case.
  for (const id of orderFetchProviders(preferred)) {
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
      const response = await runProvider(provider, targetUrl);
      return { response, provider: provider.id, attempts };
    } catch (err) {
      attempts.push({ provider: provider.id, error: err instanceof Error ? err.message : String(err) });
    }
  }

  throw new Error(
    `Web fetch failed for every enabled provider (${attempts.map((entry) => `${entry.provider}: ${entry.error}`).join("; ") || "none"})`
  );
}
