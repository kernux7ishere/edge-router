/**
 * Minimal shape needed to decide whether a provider contributes models.
 * `ProviderItem` from the admin API is structurally compatible.
 */
export interface ProviderModelSource {
  id: string;
  name: string;
  enabled: boolean;
  keyCount?: number;
  hasEnvKey?: boolean;
  models?: string[];
  allModels?: string[];
  credentials?: Array<{ enabled?: boolean }>;
}

export interface AvailableModel {
  /** Provider-qualified id, e.g. `gemini/gemini-2.5-flash`. */
  value: string;
  /** Raw model id as returned by the provider. */
  model: string;
  providerId: string;
  providerName: string;
}

const KEYLESS_PROVIDERS = new Set(["cloudflare-ai", "pollinations"]);

/**
 * A provider is usable when it is enabled, has at least one active credential
 * (or is a keyless provider), and exposes at least one enabled model.
 *
 * `provider.models` already excludes models that were turned off, while
 * `provider.allModels` includes them, so only `models` is used here.
 */
export function isProviderConfigured(provider: ProviderModelSource): boolean {
  if (!provider.enabled) return false;

  const hasEnabledCredential = provider.credentials
    ? provider.credentials.some((credential) => credential.enabled !== false)
    : (provider.keyCount || 0) > 0;

  const connected =
    hasEnabledCredential || Boolean(provider.hasEnvKey) || KEYLESS_PROVIDERS.has(provider.id);

  return connected && (provider.models?.length || 0) > 0;
}

/**
 * Flat list of every model a client can currently call, scoped to configured
 * providers only. Providers are grouped by name so the output is stable.
 */
export function listAvailableModels(providers: ProviderModelSource[]): AvailableModel[] {
  const seen = new Set<string>();
  const result: AvailableModel[] = [];

  const configured = [...providers]
    .filter(isProviderConfigured)
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const provider of configured) {
    for (const model of provider.models || []) {
      const value = model.startsWith(`${provider.id}/`) ? model : `${provider.id}/${model}`;
      if (seen.has(value)) continue;
      seen.add(value);
      result.push({
        value,
        model,
        providerId: provider.id,
        providerName: provider.name,
      });
    }
  }

  return result;
}

/**
 * Stable sort that keeps enabled models in their original order and moves
 * disabled ones to the bottom.
 */
export function sortModelsByEnabled<T extends string>(
  models: T[],
  providerId: string,
  modelStates: Record<string, { enabled: boolean } | undefined>
): T[] {
  return [...models].sort((a, b) => {
    const aEnabled = modelStates[`${providerId}/${a}`]?.enabled !== false;
    const bEnabled = modelStates[`${providerId}/${b}`]?.enabled !== false;
    if (aEnabled === bEnabled) return 0;
    return aEnabled ? -1 : 1;
  });
}
