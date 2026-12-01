/**
 * Runtime helpers shared by /v1/search and /v1/web/fetch.
 *
 * Search providers store credentials in the same KV provider credential store
 * as LLM providers, so key rotation, enable/disable and env fallbacks keep
 * working uniformly.
 */

import type { AdminConfig, AdminSearchConfig } from "@/admin/store";
import type { EnvBindings } from "@/types/provider";
import { getProviderCredentials } from "@/routing/keyPool";
import {
  SEARCH_PROVIDERS,
  type SearchProviderDefinition,
} from "@/config/searchProviders";

/** Legacy `searchConfig` fields, kept as a fallback for un-migrated configs. */
const LEGACY_KEY_FIELD: Record<string, keyof AdminSearchConfig> = {
  serper: "serperApiKey",
  tavily: "tavilyApiKey",
  firecrawl: "firecrawlApiKey",
  exa: "exaApiKey",
};

export function isProviderEnabled(cfg: AdminConfig, providerId: string): boolean {
  return cfg.providerStates?.[providerId]?.enabled !== false;
}

export function getSearchProviderBaseUrl(
  env: EnvBindings,
  cfg: AdminConfig,
  providerId: string
): string {
  const definition = SEARCH_PROVIDERS[providerId];
  const custom = cfg.providerBaseUrls?.[providerId]?.trim();
  if (custom) return custom.replace(/\/+$/, "");

  return (definition?.defaultBaseUrl || "").replace(/\/+$/, "");
}

/**
 * Ordered list of usable credentials for a search provider.
 * Stored credentials win; legacy `searchConfig` keys are only used when the
 * provider store is empty (pre-migration configs / tests).
 */
export async function getSearchProviderKeys(
  env: EnvBindings,
  cfg: AdminConfig,
  providerId: string
): Promise<string[]> {
  const credentials = await getProviderCredentials(env, providerId);
  const keys = credentials
    .filter((entry) => entry.enabled !== false)
    .map((entry) => entry.apiKey.trim())
    .filter(Boolean);

  if (keys.length === 0) {
    const field = LEGACY_KEY_FIELD[providerId];
    const legacy = field ? String(cfg.searchConfig?.[field] || "").trim() : "";
    if (legacy) keys.push(...legacy.split(",").map((key) => key.trim()).filter(Boolean));
  }

  return Array.from(new Set(keys));
}

export async function getSearchProviderKey(
  env: EnvBindings,
  cfg: AdminConfig,
  providerId: string
): Promise<string> {
  return (await getSearchProviderKeys(env, cfg, providerId))[0] || "";
}

export function listSearchProviderDefinitions(): SearchProviderDefinition[] {
  return Object.values(SEARCH_PROVIDERS);
}
