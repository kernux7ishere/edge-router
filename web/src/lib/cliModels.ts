import type { ComboConfig, ProviderItem } from "./api";
import { isProviderConfigured } from "./availableModels";
import { splitModelValue } from "./modelValue";
import { buildKnownModelIndex, unknownModelValues } from "./modelValidation";

/**
 * `buildKnownModelIndex` from `./modelValidation`. Re-exported here so callers
 * (and tests) can pair it with `splitCliSearchTerms` without a second import.
 */
export { buildKnownModelIndex } from "./modelValidation";

export interface CliModelOption {
  value: string;
  label: string;
  kind: "combo" | "model";
  /** Allowlist pattern such as `river/*`: shown, but never a snippet model. */
  wildcard?: boolean;
  /** P2-12: a restricted key's entry that matches no known model / combo. */
  unknown?: boolean;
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
 * P2-12: flags allowlist entries that no longer resolve to a model or combo
 * the gateway serves, using the same rule as the Endpoint page's allowlist
 * badges (`unknownModelValues`). Every provider is passed in (configured or
 * not) so an entry is only "unknown" when nothing serves it at all. Wildcards
 * follow `unknownModelValues` too: `river/*` is known while provider `river`
 * exists. Returns the values flagged, in input order.
 */
export function unknownCliModelValues(
  values: string[],
  providers: ProviderItem[],
  combos: ComboConfig[],
): string[] {
  return unknownModelValues(values, buildKnownModelIndex(providers, combos));
}

// ---------------------------------------------------------------------------
// Quota page: persisted auto-refresh toggle (P2-18)
// ---------------------------------------------------------------------------

/** localStorage key for the Quota page's auto-refresh toggle. */
export const QUOTA_AUTO_REFRESH_STORAGE_KEY = "quota.autoRefresh";

/** The subset of the Web Storage API the helper needs (node-test friendly). */
export interface StringStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * Reads the persisted Quota auto-refresh flag. Absent / unreadable / any value
 * other than the explicit `"false"` means on (the historical default).
 */
export function readQuotaAutoRefresh(storage?: StringStorage | null): boolean {
  if (!storage) return true;
  try {
    return storage.getItem(QUOTA_AUTO_REFRESH_STORAGE_KEY) !== "false";
  } catch {
    return true;
  }
}

/** Persists the Quota auto-refresh flag (`"true"` / `"false"`). */
export function writeQuotaAutoRefresh(value: boolean, storage?: StringStorage | null): void {
  if (!storage) return;
  try {
    storage.setItem(QUOTA_AUTO_REFRESH_STORAGE_KEY, value ? "true" : "false");
  } catch {
    // Storage full / disabled: the toggle keeps working for this session.
  }
}

/**
 * Options for a restricted key with stale entries marked (P2-12): unknown
 * entries stay listed (removing them silently would hide the key's real state)
 * but are flagged so the picker can warn and the page can filter them out of
 * any snippet. A wildcard is never an `unknown` snippet model even when its
 * provider is gone.
 */
export function restrictedModelOptionsWithKnown(
  key: { allowedModels?: string[] } | null,
  providers: ProviderItem[],
  combos: ComboConfig[],
): CliModelOption[] {
  const options = restrictedModelOptions(key);
  if (options.length === 0) return options;
  const unknown = new Set(
    unknownCliModelValues(options.map((o) => o.value), providers, combos).map((v) => v.toLowerCase()),
  );
  return options.map((o) => (unknown.has(o.value.toLowerCase()) ? { ...o, unknown: true } : o));
}

/**
 * Keeps the current selection when it is still valid, else takes the first
 * concrete (non-wildcard) option, else `""`. P1-11: a pattern is only kept if
 * it is literally what the user picked; it is never chosen automatically.
 * There is no built-in default combo any more, so an empty catalogue yields
 * an empty selection (never a name that may not exist).
 */
export function pickValidModel(
  options: CliModelOption[],
  previous: string,
  fallback = ""
): string {
  const current = (previous || "").trim();
  if (current && options.some((o) => o.value === current)) return current;
  const concrete = options.find((o) => !o.wildcard);
  if (concrete) return concrete.value;
  return fallback;
}

/**
 * Keeps the previous multi-selection: every entry the catalogue still offers
 * stays (in order); if none survives, falls back to the first concrete model
 * (never a wildcard, never an unknown) via `pickValidModel`.
 */
export function keepValidModels(options: CliModelOption[], previous: string[]): string[] {
  const kept = previous.filter((value) => options.some((o) => o.value === value));
  if (kept.length > 0) return kept;
  const fallback = pickValidModel(options, "");
  return fallback ? [fallback] : [];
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

/**
 * One search token for `filterCliModels`: `term` must appear (case-insensitive
 * substring), `-term` must not, `/pattern/flags` is a regular expression.
 * A `/.../` token whose body does not compile falls back to a literal substring.
 */
export interface CliSearchTerm {
  kind: "include" | "exclude" | "regex";
  /** Literal text (lowercased for include/exclude) or the regex source. */
  value: string;
  regex?: RegExp;
}

/**
 * Tokenises a CLI model search string. Whitespace separates terms; a term may
 * be a quoted string (`"deepseek v4"`), a `/regex/` (optionally with flags), or
 * a `-exclusion` (a `-` before `/regex/` also excludes). Invalid regexes fall
 * back to a literal substring so a half-typed query still filters.
 */
export function splitCliSearchTerms(query: string): CliSearchTerm[] {
  const raw = (query || "").trim();
  if (!raw) return [];
  // The regex branch allows escaped characters inside the body (`\/`, `\s`) so
  // `/^openai\//` is one token rather than text plus a stray `/`.
  const tokens = raw.match(/"[^"]*"|\/(?:\\.|[^/\s\\])+\/[a-z]*|\S+/g) || [];
  const terms: CliSearchTerm[] = [];
  for (const token of tokens) {
    let text = token;
    let exclude = false;
    if (text.startsWith("-") && text.length > 1) {
      exclude = true;
      text = text.slice(1);
    }
    if (text.length >= 2 && text.startsWith("/") && text.lastIndexOf("/") > 0) {
      const body = text.slice(1, text.lastIndexOf("/"));
      const flags = text.slice(text.lastIndexOf("/") + 1).replace(/[^a-z]/g, "");
      try {
        terms.push({
          kind: exclude ? "exclude" : "regex",
          value: body,
          regex: new RegExp(body, flags.includes("i") ? flags : `${flags}i`),
        });
        continue;
      } catch {
        // Unterminated / invalid pattern: treat it as text below.
      }
    }
    if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) text = text.slice(1, -1);
    if (!text) continue;
    terms.push({ kind: exclude ? "exclude" : "include", value: text.toLowerCase() });
  }
  return terms;
}

/**
 * True when a model id satisfies every search term. The haystack is the id
 * plus the part after its provider/combo namespace, so `70b` still matches
 * `groq/llama-3.3-70b-versatile`.
 */
export function matchesCliSearch(option: CliModelOption, terms: CliSearchTerm[]): boolean {
  const parts = splitModelValue(option.value, [], []);
  const haystack = option.value.toLowerCase();
  const modelPart = (parts.model || "").toLowerCase();
  for (const term of terms) {
    if (term.kind === "regex") {
      const regex = term.regex!;
      regex.lastIndex = 0;
      if (!regex.test(option.value) && !(modelPart && regex.test(modelPart))) return false;
    } else if (term.kind === "exclude") {
      if (haystack.includes(term.value) || (modelPart && modelPart.includes(term.value))) return false;
    } else if (!haystack.includes(term.value) && !(modelPart && modelPart.includes(term.value))) {
      // The full id is the canonical match; a bare model substring also counts.
      return false;
    }
  }
  return true;
}

/**
 * Case-insensitive search across the option id (not the "Combo:" label prefix).
 * Supports `-exclusion` terms and `/regex/` patterns (P2-11).
 */
export function filterCliModels(options: CliModelOption[], query: string): CliModelOption[] {
  const terms = splitCliSearchTerms(query);
  if (terms.length === 0) return options;
  return options.filter((o) => matchesCliSearch(o, terms));
}
