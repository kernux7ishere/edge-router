import { afterEach, beforeEach, describe, expect, it } from "vitest";
import app from "@/index";
import { invalidateCache, setStoredProviderCredentials } from "@/admin/store";
import {
  getSearchProviderRoles,
  hasSearchProviderRole,
  SEARCH_PROVIDERS,
} from "@/config/searchProviders";
import type { EnvBindings } from "@/types/provider";

/**
 * Workstream B / Feature 4 — Search & Fetch providers carry multiple roles.
 *
 * The admin /config response must list Firecrawl once with roles that include
 * both "search" and "fetch", while the legacy single `category` stays for
 * backward compatibility.
 */

function createMockEnv(): EnvBindings {
  const kvStore: Record<string, string> = {};
  return {
    AUTH_TOKEN: "master-secret-b4",
    OMNI_KEYS: {
      get: async (key: string) => kvStore[key] ?? null,
      put: async (key: string, value: string) => {
        kvStore[key] = value;
      },
      delete: async (key: string) => {
        delete kvStore[key];
      },
    } as unknown as KVNamespace,
    OMNI_CACHE: {
      get: async () => null,
      put: async () => {},
      delete: async () => {},
    } as unknown as KVNamespace,
  };
}

const auth = { Authorization: "Bearer master-secret-b4", "Content-Type": "application/json" };

type ConfigProvider = {
  id: string;
  category?: string;
  roles?: string[];
  keyCount?: number;
  keys?: string[];
};

describe("Workstream B — Firecrawl has search + fetch roles", () => {
  beforeEach(() => {
    invalidateCache();
  });
  afterEach(() => {
    invalidateCache();
  });

  it("registry defines roles for every search provider", () => {
    expect(SEARCH_PROVIDERS["tavily"].roles).toEqual(["search"]);
    expect(SEARCH_PROVIDERS["exa"].roles).toEqual(["search"]);
    expect(SEARCH_PROVIDERS["serper"].roles).toEqual(["search"]);
    expect(SEARCH_PROVIDERS["jina-reader"].roles).toEqual(["fetch"]);
    expect(getSearchProviderRoles(SEARCH_PROVIDERS["firecrawl"])).toEqual(["search", "fetch"]);
    expect(hasSearchProviderRole("firecrawl", "search")).toBe(true);
    expect(hasSearchProviderRole("firecrawl", "fetch")).toBe(true);
    expect(hasSearchProviderRole("tavily", "fetch")).toBe(false);
    // Backward-compatible single category is still present.
    expect(SEARCH_PROVIDERS["firecrawl"].category).toBe("search");
  });

  it("GET /api/admin/config lists firecrawl once with roles containing search and fetch", async () => {
    const env = createMockEnv();
    await setStoredProviderCredentials(env, "firecrawl", [{ apiKey: "fc-test-key-1234" }]);

    const res = await app.request("/api/admin/config", { headers: auth }, env);
    expect(res.status).toBe(200);
    const json = (await res.json()) as { providers: ConfigProvider[] };

    const firecrawls = json.providers.filter((p) => p.id === "firecrawl");
    expect(firecrawls).toHaveLength(1);
    const firecrawl = firecrawls[0];
    expect(firecrawl.category).toBe("search");
    expect(firecrawl.roles).toEqual(expect.arrayContaining(["search", "fetch"]));
    expect(firecrawl.keyCount).toBe(1);

    // Single-role providers keep exactly their role.
    const tavily = json.providers.find((p) => p.id === "tavily");
    expect(tavily?.roles).toEqual(["search"]);
    const jina = json.providers.find((p) => p.id === "jina-reader");
    expect(jina?.roles).toEqual(["fetch"]);
  });
});
