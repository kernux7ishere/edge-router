/**
 * "Can this provider actually serve a request right now?" helpers.
 *
 * A provider can be enabled in the config while every credential is disabled
 * (e.g. both Antigravity OAuth accounts switched off). In that state it is a
 * dead end: the cascade burns an attempt with status 0 and /v1/models still
 * advertises models nobody can call.
 */

import type { AdminConfigView } from "@/admin/store";
import { getProviderCredentials } from "@/routing/keyPool";
import type { EnvBindings } from "@/types/provider";

/**
 * Provider ids (from `ids`) that can serve a request right now: the provider is
 * enabled and has at least one usable credential, or needs none at all.
 *
 * Used by the cascade to skip combo steps that cannot work, so a dead first
 * step does not burn an attempt and a retry before failing over.
 */
export async function usableProviderIds(
  env: EnvBindings,
  adminCfg: Pick<AdminConfigView, "providerStates">,
  ids: Iterable<string>
): Promise<Set<string>> {
  const unique = Array.from(new Set(ids));
  const usable = new Set<string>();
  await Promise.all(
    unique.map(async (id) => {
      if (adminCfg.providerStates?.[id]?.enabled === false) return;
      if (KEYLESS_PROVIDERS.has(id)) {
        usable.add(id);
        return;
      }
      const credentials = await getProviderCredentials(env, id).catch(() => []);
      if (credentials.length > 0) usable.add(id);
    })
  );
  return usable;
}

/** Built-in providers that work without any credential (native binding / keyless). */
export const KEYLESS_PROVIDERS: ReadonlySet<string> = new Set(["cloudflare-ai", "pollinations"]);

/**
 * True when at least one stored credential has `enabled !== false`.
 * `credentials` is the array returned by GET /api/admin/config for a provider.
 */
export function hasUsableCredential(
  provider: {
    id?: string;
    credentials?: Array<{ enabled?: boolean }>;
    hasEnvKey?: boolean;
    keyCount?: number;
  },
  keylessProviders: ReadonlySet<string> = KEYLESS_PROVIDERS
): boolean {
  if (provider.id && keylessProviders.has(provider.id)) return true;
  if (provider.hasEnvKey) return true;
  const credentials = provider.credentials || [];
  if (credentials.some((c) => c.enabled !== false)) return true;
  // No credential list available: fall back to the key count.
  if (credentials.length === 0) return (provider.keyCount ?? 0) > 0;
  return false;
}

/**
 * True when at least one stored credential has `enabled !== false`
 * (`stored` is the raw credential list, env keys not included).
 */
export function envHasUsableCredential(
  providerId: string,
  stored: Array<{ enabled?: boolean }>,
  envKeys: boolean,
  keylessProviders: ReadonlySet<string> = KEYLESS_PROVIDERS
): boolean {
  if (keylessProviders.has(providerId)) return true;
  if (envKeys) return true;
  return stored.some((c) => c.enabled !== false);
}

/**
 * Provider ids whose catalog entries must not be advertised in /v1/models:
 * the provider is disabled, or it is enabled but has no usable credential.
 */
export function unusableProviderIds(
  adminCfg: Pick<AdminConfigView, "providerStates">,
  configured: ReadonlySet<string>
): Set<string> {
  const unusable = new Set<string>();
  const ids = new Set<string>([...Object.keys(adminCfg.providerStates || {}), ...configured]);
  for (const id of ids) {
    const state = adminCfg.providerStates?.[id];
    if (state && state.enabled === false) {
      unusable.add(id);
      continue;
    }
    // Only providers we know about: entries without a credential record are
    // either disabled above or simply not configured.
    if (!configured.has(id) && state?.enabled !== true) unusable.add(id);
  }
  return unusable;
}
