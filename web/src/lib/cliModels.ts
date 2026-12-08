import type { ComboConfig, ProviderItem } from "./api";
import { isProviderConfigured } from "./availableModels";
import { splitModelValue } from "./modelValue";

export interface CliModelOption {
  value: string;
  label: string;
  kind: "combo" | "model";
  /** Allowlist pattern such as `river/*`: shown, but never a snippet model. */
  wildcard?: boolean;
}

/** Canonical value for a provider's model: `provider/model` (keeps @cf/ ids as-is). */
export function canonicalModelId(providerId: string, model: string): string {
  if (model.startsWith(`${providerId}/`)) return model;
  return `${providerId}/${model}`;
}

/**
 * Full model/combo catalogue for the CLI Configure picker: every enabled combo
 * plus every model of every configured provider, using the canonical
 * `provider/model` ids /v1/chat/completions accepts. No truncation — the caller
 * filters as the admin types.
 */
export function listCliModelOptions(providers: ProviderItem[], combos: ComboConfig[]): CliModelOption[] {
  const out: CliModelOption[] = [];
  const seen = new Set<string>();
  for (const c of combos) {
    if (c.enabled === false) continue;
    const key = c.id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ value: c.id, label: `Combo: ${c.id}`, kind: "combo" });
  }
  for (const p of providers) {
    if (!isProviderConfigured(p)) continue;
    for (const raw of p.models || []) {
      const value = canonicalModelId(p.id, raw);
      if (seen.has(value.toLowerCase())) continue;
      seen.add(value.toLowerCase());
      out.push({ value, label: value, kind: "model" });
    }
  }
  return out;
}

/** True when the key only allows a subset of models (explicit allowlist). */
export function isKeyRestricted(key: { restricted?: boolean; allowedModels?: string[] } | null): boolean {
  if (!key) return false;
  if (typeof key.restricted === "boolean") return key.restricted;
  const list = key.allowedModels || [];
  return list.length > 0 && !list.includes("*");
}

/**
 * An allowlist entry that is a pattern (`river/*`, `gemini/*`, a lone `*`),
 * not a model id a client can send. P1-11: such entries must never end up in
 * a generated snippet.
 */
export function isWildcardModel(entry: string): boolean {
  const value = (entry || "").trim();
  return value === "*" || value.includes("*");
}

/**
 * Options for a restricted key: its allowlist entries as-is, wildcards kept so
 * the picker can show them (marked via `wildcard`) and never auto-select them.
 * P2-7: a lone `*` is not a usable model either — it is left out entirely.
 */
export function restrictedModelOptions(key: { allowedModels?: string[] } | null): CliModelOption[] {
  return (key?.allowedModels || [])
    .filter((entry) => entry && entry.trim())
    .map((entry): CliModelOption => {
      const wildcard = isWildcardModel(entry);
      return {
        value: entry,
        label: entry,
        kind: entry.endsWith("/*") ? "combo" : "model",
        wildcard,
      };
    })
    .filter((option) => !(option.wildcard && option.value.trim() === "*"));
}

/**
 * Keeps the current selection when it is still valid, else takes the first
 * concrete (non-wildcard) option. P1-11: a pattern is only kept if it is
 * literally what the user picked; it is never chosen automatically.
 */
export function pickValidModel(
  options: CliModelOption[],
  previous: string,
  fallback = "omni-free"
): string {
  const current = (previous || "").trim();
  if (current && options.some((o) => o.value === current)) return current;
  const concrete = options.find((o) => !o.wildcard);
  if (concrete) return concrete.value;
  return fallback;
}

/** True when the catalogue has nothing a snippet could legitimately use. */
export function hasConcreteModel(options: CliModelOption[]): boolean {
  return options.some((o) => !o.wildcard);
}

/** Option for the key picker: disabled keys stay listed, clearly marked (P2-9). */
export function keyOptionLabel(key: {
  name: string;
  keyPreview: string;
  restricted?: boolean;
  allowedModels?: string[];
  enabled?: boolean;
}): string {
  const restricted = isKeyRestricted(key);
  const disabled = key.enabled === false ? " (disabled)" : "";
  return `${key.name} — ${key.keyPreview}${restricted ? ` (${(key.allowedModels || []).length} models)` : ""}${disabled}`;
}

/** Case-insensitive search across the option id (not the "Combo:" label prefix). */
export function filterCliModels(options: CliModelOption[], query: string): CliModelOption[] {
  const q = (query || "").trim().toLowerCase();
  if (!q) return options;
  // Reuse the tokenised search (supports "-exclusion" and /regex/) on the value.
  return options.filter((o) => {
    const parts = splitModelValue(o.value, [], []);
    const haystack = `${o.value} ${parts.model}`.toLowerCase();
    return q.split(/\s+/).every((term) => !term || haystack.includes(term));
  });
}
