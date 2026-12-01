import type { ComboConfig, ProviderItem } from "./api";
import { isProviderConfigured } from "./availableModels";
import { splitModelValue } from "./modelValue";

export interface CliModelOption {
  value: string;
  label: string;
  kind: "combo" | "model";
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
 * Options for a restricted key: its allowlist entries as-is (wildcards such as
 * `omni-best-tools/*` stay literal, they are not expanded).
 */
export function restrictedModelOptions(key: { allowedModels?: string[] } | null): CliModelOption[] {
  return (key?.allowedModels || [])
    .filter((entry) => entry && entry !== "*")
    .map((entry) => ({ value: entry, label: entry, kind: entry.endsWith("/*") ? "combo" : "model" }));
}

/** Keeps the current selection when it is still valid, else takes the first option. */
export function pickValidModel(
  options: CliModelOption[],
  previous: string,
  fallback = "omni-free"
): string {
  const current = (previous || "").trim();
  if (current && options.some((o) => o.value === current)) return current;
  if (options.length > 0) return options[0].value;
  return fallback;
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
