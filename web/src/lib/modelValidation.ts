import type { ComboConfig, ProviderItem } from "./api";

/**
 * Validates virtual-key allowlist entries (and combo steps) against the models
 * the gateway actually serves.
 *
 * Canonical model ids are `provider/model`; a bare id is also valid when
 * exactly one provider serves it, and any combo id is valid. Model names may
 * contain slashes, so the provider prefix is matched against the known
 * provider list instead of being split at the first "/".
 */

export interface CanonicalModel {
  providerId: string;
  model: string;
}

export function canonicalModels(providers: ProviderItem[]): CanonicalModel[] {
  const out: CanonicalModel[] = [];
  const seen = new Set<string>();
  for (const p of providers) {
    for (const raw of p.models || []) {
      const prefix = `${p.id}/`;
      const model = raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
      const key = `${p.id}\u0000${model}`.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ providerId: p.id, model });
    }
  }
  return out;
}

export interface KnownModelIndex {
  /** Every canonical `provider/model` id (lowercased). */
  canonical: Set<string>;
  /** Bare model ids (lowercased) and how many providers serve each. */
  bareCounts: Map<string, number>;
  /** Combo ids (lowercased). */
  combos: Set<string>;
  providers: ProviderItem[];
}

export function buildKnownModelIndex(
  providers: ProviderItem[],
  combos: ComboConfig[] = []
): KnownModelIndex {
  const canonical = new Set<string>();
  const bareCounts = new Map<string, number>();
  for (const { providerId, model } of canonicalModels(providers)) {
    canonical.add(`${providerId}/${model}`.toLowerCase());
    const bare = model.toLowerCase();
    bareCounts.set(bare, (bareCounts.get(bare) || 0) + 1);
  }
  return {
    canonical,
    bareCounts,
    combos: new Set(combos.map((c) => (c.id || "").toLowerCase()).filter(Boolean)),
    providers,
  };
}

/** Splits `provider/model`, matching a known provider id (longest first). */
export function parseCanonicalId(
  value: string,
  providers: ProviderItem[]
): { providerId: string; model: string; isWildcard: boolean } | null {
  const trimmed = (value || "").trim().toLowerCase();
  if (!trimmed) return null;
  const ids = providers
    .map((p) => p.id.trim().toLowerCase())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  for (const id of ids) {
    if (trimmed === `${id}/*`) return { providerId: id, model: "*", isWildcard: true };
    if (trimmed.startsWith(`${id}/`)) {
      return { providerId: id, model: trimmed.slice(id.length + 1), isWildcard: false };
    }
  }
  return null;
}

/** True when the allowlist entry refers to a model / combo the gateway knows. */
export function isKnownModelValue(value: string, index: KnownModelIndex): boolean {
  const raw = (value || "").trim().toLowerCase();
  if (!raw) return false;
  if (raw === "*") return true;
  if (index.combos.has(raw)) return true;

  const parsed = parseCanonicalId(raw, index.providers);
  if (parsed) {
    if (parsed.isWildcard) {
      return index.providers.some((p) => p.id.toLowerCase() === parsed.providerId);
    }
    return index.canonical.has(`${parsed.providerId}/${parsed.model}`);
  }
  // Bare id: valid when at least one provider serves it.
  return (index.bareCounts.get(raw) || 0) > 0;
}

export function unknownModelValues(values: string[], index: KnownModelIndex): string[] {
  return values.filter((v) => v && v !== "*" && !isKnownModelValue(v, index));
}
