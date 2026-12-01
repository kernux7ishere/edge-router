/**
 * SPA route table (path <-> page). Kept free of React so it can be unit tested.
 */

export type PageId =
  | "endpoint"
  | "providers"
  | "proxy-pools"
  | "combos"
  | "usage"
  | "quota"
  | "cli-tools"
  | "settings";

export const VALID_PAGES: PageId[] = [
  "endpoint",
  "providers",
  "proxy-pools",
  "combos",
  "usage",
  "quota",
  "cli-tools",
  "settings",
];

/** Short path aliases kept for old bookmarks. The canonical path stays in the value. */
export const PAGE_ALIASES: Record<string, PageId> = {
  cli: "cli-tools",
};

/** Canonical path for a page ("/" for the home page). */
export function pathForPage(page: PageId): string {
  return page === "endpoint" ? "/" : `/${page}`;
}

/** Path for a provider detail page. */
export function pathForProvider(providerId: string): string {
  return `/providers/${encodeURIComponent(providerId)}`;
}

export function routeFromPath(pathname: string): { page: PageId; providerId: string | null } {
  const clean = pathname.replace(/^\/+|\/+$/g, "");
  if (!clean || clean.toLowerCase() === "dashboard") {
    return { page: "endpoint", providerId: null };
  }
  const stripped = clean.replace(/^dashboard\//i, "");
  const providerMatch = stripped.match(/^providers\/([^/]+)$/i);
  if (providerMatch) {
    return { page: "providers", providerId: decodeURIComponent(providerMatch[1]) };
  }
  const lower = stripped.toLowerCase();
  if (PAGE_ALIASES[lower]) {
    return { page: PAGE_ALIASES[lower], providerId: null };
  }
  if ((VALID_PAGES as string[]).includes(lower)) {
    return { page: lower as PageId, providerId: null };
  }
  return { page: "endpoint", providerId: null };
}
