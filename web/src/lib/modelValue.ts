import type { ComboConfig, ProviderItem } from "./api";

/**
 * Model ids are namespaced by provider at the gateway: `provider/model`.
 * Model names can contain slashes themselves (`deepseek-ai/DeepSeek-V4.1-Flash`),
 * so the provider part can only be split by matching known provider / combo ids.
 */
export interface ModelValueParts {
  /** Provider (or combo) namespace, e.g. `river-ai`. Empty for bare model ids. */
  providerId: string;
  /** Model part without the provider prefix, e.g. `deepseek-ai/DeepSeek-V4.1-Flash`. */
  model: string;
  /** True when the value is a provider wildcard such as `river-ai/*`. */
  isWildcard: boolean;
  /** True when the namespace is a combo id rather than a provider id. */
  isCombo: boolean;
}

export function modelValueProviderIds(providers: ProviderItem[], combos: ComboConfig[] = []): string[] {
  const ids = [
    ...providers.map((p) => p.id),
    ...combos.map((c) => c.id),
  ]
    .map((id) => (id || "").trim().toLowerCase())
    .filter(Boolean);
  // Longest first so `river-ai` wins over a hypothetical `river` prefix.
  return Array.from(new Set(ids)).sort((a, b) => b.length - a.length);
}

export function splitModelValue(
  value: string,
  providers: ProviderItem[] = [],
  combos: ComboConfig[] = []
): ModelValueParts {
  const trimmed = (value || "").trim();
  if (!trimmed) return { providerId: "", model: "", isWildcard: false, isCombo: false };

  const lower = trimmed.toLowerCase();
  const comboIds = new Set(combos.map((c) => (c.id || "").trim().toLowerCase()));
  for (const id of modelValueProviderIds(providers, combos)) {
    if (lower === id) {
      return { providerId: trimmed, model: "", isWildcard: true, isCombo: comboIds.has(id) };
    }
    if (lower.startsWith(`${id}/`)) {
      const rest = trimmed.slice(id.length + 1);
      return {
        providerId: trimmed.slice(0, id.length),
        model: rest,
        isWildcard: rest === "*",
        isCombo: comboIds.has(id),
      };
    }
  }

  // Wildcard without a matching provider, e.g. `my-combo/*` or `some-gateway/*`.
  if (lower.endsWith("/*")) {
    return { providerId: trimmed.slice(0, -2), model: "*", isWildcard: true, isCombo: comboIds.has(lower.slice(0, -2)) };
  }
  return { providerId: "", model: trimmed, isWildcard: false, isCombo: comboIds.has(lower) };
}
