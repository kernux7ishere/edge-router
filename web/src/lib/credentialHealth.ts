import type { ProviderCredentialItem, ProviderItem } from "./api";

/** Providers that work with no credential at all (native binding / keyless). */
export const KEYLESS_PROVIDERS: ReadonlySet<string> = new Set(["cloudflare-ai", "pollinations"]);

/** Search providers are configured through their own key store, not credentials. */
const SEARCH_PROVIDER_TYPES = new Set(["search", "fetch"]);

export function isKeylessProvider(providerId: string): boolean {
  return KEYLESS_PROVIDERS.has(providerId);
}

/** Credentials that can actually serve a request (enabled !== false). */
export function enabledCredentials(credentials?: ProviderCredentialItem[]): ProviderCredentialItem[] {
  return (credentials || []).filter((c) => c.enabled !== false);
}

/**
 * True when the provider can serve a request right now: any enabled credential,
 * an environment key, or a provider that needs no key at all.
 */
export function hasUsableCredential(provider: ProviderItem): boolean {
  if (isKeylessProvider(provider.id)) return true;
  if (provider.hasEnvKey) return true;
  if (SEARCH_PROVIDER_TYPES.has(provider.providerType || "")) {
    // Search/fetch providers without a required key (e.g. Jina Reader) always work.
    return !provider.requiresKey || provider.keyCount > 0;
  }
  const credentials = provider.credentials;
  if (credentials && credentials.length > 0) return enabledCredentials(credentials).length > 0;
  return provider.keyCount > 0;
}

/**
 * A provider the admin clearly intends to use (it has, or had, credentials)
 * but that cannot serve anything because every credential is disabled.
 */
export function isProviderDead(provider: ProviderItem): boolean {
  if (!provider.enabled) return false;
  if (hasUsableCredential(provider)) return false;
  const credentials = provider.credentials || [];
  if (credentials.length > 0) return true;
  // Custom providers with models registered but no keys yet.
  return !provider.isBuiltIn && (provider.allModels?.length ?? 0) > 0;
}

/** Provider ids that currently have no usable credential (for combo/key checks). */
export function deadProviderIds(providers: ProviderItem[]): Set<string> {
  const dead = new Set<string>();
  for (const p of providers) {
    if (!hasUsableCredential(p)) dead.add(p.id);
  }
  return dead;
}
