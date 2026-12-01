/**
 * Persistence for the Providers list UI state.
 *
 * `ProvidersPage` unmounts when a provider detail page opens, so the
 * search/category/status filters and the scroll offset have to survive in
 * sessionStorage. Without this, going back always lands at the top of the
 * "All Types" list instead of the tab the user was browsing.
 */

export type ProvidersCategoryFilter = "all" | "oauth" | "apikey" | "search" | "custom";
export type ProvidersStatusFilter = "all" | "configured" | "disabled";

export interface ProvidersListState {
  search: string;
  categoryFilter: ProvidersCategoryFilter;
  statusFilter: ProvidersStatusFilter;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const DEFAULT_PROVIDERS_LIST_STATE: ProvidersListState = {
  search: "",
  categoryFilter: "all",
  statusFilter: "all",
};

const CATEGORY_FILTERS: readonly ProvidersCategoryFilter[] = [
  "all",
  "oauth",
  "apikey",
  "search",
  "custom",
];

const STATUS_FILTERS: readonly ProvidersStatusFilter[] = ["all", "configured", "disabled"];

const FILTERS_KEY = "edge-router:providers:filters:v1";
const SCROLL_KEY = "edge-router:providers:scroll:v1";

function isCategoryFilter(value: unknown): value is ProvidersCategoryFilter {
  return typeof value === "string" && (CATEGORY_FILTERS as readonly string[]).includes(value);
}

function isStatusFilter(value: unknown): value is ProvidersStatusFilter {
  return typeof value === "string" && (STATUS_FILTERS as readonly string[]).includes(value);
}

/** Parses a stored payload defensively: unknown/invalid values fall back to defaults. */
export function parseProvidersListState(raw: string | null | undefined): ProvidersListState {
  if (!raw) return { ...DEFAULT_PROVIDERS_LIST_STATE };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ...DEFAULT_PROVIDERS_LIST_STATE };
  }
  if (!parsed || typeof parsed !== "object") return { ...DEFAULT_PROVIDERS_LIST_STATE };
  const value = parsed as Record<string, unknown>;
  return {
    search: typeof value.search === "string" ? value.search.slice(0, 200) : "",
    categoryFilter: isCategoryFilter(value.categoryFilter) ? value.categoryFilter : "all",
    statusFilter: isStatusFilter(value.statusFilter) ? value.statusFilter : "all",
  };
}

export function readProvidersListState(storage: StorageLike): ProvidersListState {
  try {
    return parseProvidersListState(storage.getItem(FILTERS_KEY));
  } catch {
    return { ...DEFAULT_PROVIDERS_LIST_STATE };
  }
}

export function writeProvidersListState(storage: StorageLike, state: ProvidersListState): void {
  try {
    storage.setItem(FILTERS_KEY, JSON.stringify(state));
  } catch {
    // Storage can be unavailable (private mode / quota); losing the filter
    // state is harmless, so ignore it.
  }
}

export function readProvidersScrollTop(storage: StorageLike): number {
  try {
    const raw = storage.getItem(SCROLL_KEY);
    if (raw === null) return 0;
    const value = Number(raw);
    return Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
  } catch {
    return 0;
  }
}

export function writeProvidersScrollTop(storage: StorageLike, top: number): void {
  try {
    const value = Number.isFinite(top) && top > 0 ? Math.round(top) : 0;
    storage.setItem(SCROLL_KEY, String(value));
  } catch {
    // See writeProvidersListState.
  }
}
