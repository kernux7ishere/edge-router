import { describe, expect, it, vi, afterEach } from "vitest";
import app from "@/index";
import {
  saveAdminConfig,
  markVirtualKeyRevoked,
  isVirtualKeyRevoked,
  invalidateCache,
  type AdminConfig,
} from "@/admin/store";
import { authorizeApiRequest } from "@/routing/cascade";
import { dispatchSearch } from "@/search/dispatcher";
import { dispatchFetchCascade, FETCH_DEFAULT_MAX_CHARS } from "@/search/fetchCascade";
import type { EnvBindings } from "@/types/provider";

function makeConfig(overrides: Partial<AdminConfig> = {}): AdminConfig {
  return {
    version: 4,
    _seq: 1,
    providerStates: {},
    customProviders: {},
    modelStates: {},
    customModels: {},
    removedModels: {},
    virtualKeys: {},
    combos: {},
    searchConfig: {
      activeProvider: "auto",
      searchOrder: [],
      disabledSearchProviders: [],
      fetchOrder: [],
      disabledFetchProviders: [],
    },
    ...overrides,
  };
}

function createMemoryKv(initial: Record<string, string> = {}) {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    data,
    get: async (key: string) => data.get(key) ?? null,
    put: async (key: string, value: string) => {
      data.set(key, value);
    },
    delete: async (key: string) => {
      data.delete(key);
    },
    list: async () => ({
      keys: [...data.keys()].map((name) => ({ name })),
      list_complete: true,
      cursor: "",
    }),
  };
}

function makeEnv(kvData: Record<string, string> = {}, extra: Record<string, unknown> = {}): EnvBindings {
  const kv = createMemoryKv(kvData);
  return {
    OMNI_KEYS: kv,
    OMNI_CACHE: createMemoryKv(),
    AUTH_TOKEN: "test-auth-token",
    ADMIN_API_KEY: "test-admin-secret",
    ...extra,
  } as unknown as EnvBindings;
}

afterEach(() => {
  vi.restoreAllMocks();
  invalidateCache();
});

describe("admin:config overwrite guard", () => {
  it("refuses to overwrite a populated admin:config with an empty/near-default config", async () => {
    const populated = makeConfig({
      _seq: 5,
      virtualKeys: {
        "sk-live-1": {
          id: "sk-live-1",
          name: "Live Key",
          enabled: true,
          allowedModels: ["*"],
          createdAt: "2026-12-01T00:00:00.000Z",
          totalRequests: 10,
        },
      },
    });
    const env = makeEnv({ "admin:config": JSON.stringify(populated) });
    const emptyCfg = makeConfig({ _seq: 6 });
    await expect(saveAdminConfig(env, emptyCfg)).rejects.toThrow(/Refusing to overwrite populated admin:config/);
  });

  it("refuses to overwrite a config with _seq > 0 using _seq = 0", async () => {
    const populated = makeConfig({
      _seq: 12,
      virtualKeys: {
        "sk-live-1": {
          id: "sk-live-1",
          name: "Live Key",
          enabled: true,
          allowedModels: ["*"],
          createdAt: "2026-12-01T00:00:00.000Z",
          totalRequests: 10,
        },
      },
    });
    const env = makeEnv({ "admin:config": JSON.stringify(populated) });
    const staleCfg: AdminConfig = { ...populated, _seq: 0 };
    await expect(saveAdminConfig(env, staleCfg)).rejects.toThrow(/unversioned _seq=0/);
  });
});

describe("fast virtual key revocation", () => {
  it("marks per-key revocation marker and immediately rejects revoked key", async () => {
    const env = makeEnv();
    expect(await isVirtualKeyRevoked(env, "sk-rev-1")).toBe(false);
    await markVirtualKeyRevoked(env, "sk-rev-1");
    expect(await isVirtualKeyRevoked(env, "sk-rev-1")).toBe(true);
    const kv = env.OMNI_KEYS as unknown as ReturnType<typeof createMemoryKv>;
    expect(kv.data.get("admin:revoked:sk-rev-1")).toBe("1");
  });
});

describe("restricted key allowUtilityEndpoints toggle", () => {
  const basePrincipal = {
    kind: "virtual" as const,
    id: "sk-restricted",
    name: "Restricted",
    allowedModels: ["deepseek/deepseek-chat"],
  };

  it("blocks utility endpoints when allowUtilityEndpoints is off (default)", async () => {
    const env = makeEnv();
    const res = await authorizeApiRequest(
      { model: "" },
      env,
      makeConfig(),
      { ...basePrincipal, allowUtilityEndpoints: false },
      undefined,
      false,
      { isUtilityEndpoint: true },
    );
    expect(res).not.toBeNull();
    expect(res?.status).toBe(403);
  });

  it("allows utility endpoints when allowUtilityEndpoints is on, while still blocking disallowed chat models", async () => {
    const env = makeEnv();
    const onPrincipal = { ...basePrincipal, allowUtilityEndpoints: true };
    const cfg = makeConfig();

    const utilRes = await authorizeApiRequest(
      { model: "" },
      env,
      cfg,
      onPrincipal,
      undefined,
      false,
      { isUtilityEndpoint: true },
    );
    expect(utilRes).toBeNull();

    const chatDisallowed = await authorizeApiRequest(
      { model: "gemini/gemini-2.5-flash" },
      env,
      cfg,
      onPrincipal,
    );
    expect(chatDisallowed).not.toBeNull();
    expect(chatDisallowed?.status).toBe(403);

    const chatAllowed = await authorizeApiRequest(
      { model: "deepseek/deepseek-chat" },
      env,
      cfg,
      onPrincipal,
    );
    expect(chatAllowed).toBeNull();
  });
});

describe("POST /v1/messages validation", () => {
  it("returns 400 invalid_request_error on empty object body instead of 500 TypeError", async () => {
    const cfg = makeConfig({
      virtualKeys: {
        "sk-test-msg": {
          id: "sk-test-msg",
          name: "Test",
          enabled: true,
          allowedModels: ["*"],
          createdAt: "2026-12-01T00:00:00.000Z",
          totalRequests: 0,
        },
      },
    });
    const env = makeEnv(
      { "admin:config": JSON.stringify(cfg) },
      { TAVILY_API_KEY: "tvly-test" },
    );
    const res = await app.request(
      "/v1/messages",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer sk-test-msg",
        },
        body: "{}",
      },
      env,
    );
    expect(res.status).toBe(400);
    const json = (await res.json()) as any;
    expect(json?.error?.type).toBe("invalid_request_error");
  });
});

describe("Search validation & Tavily limit cap", () => {
  it("returns 400 invalid_request_error for unsupported type: 'image'", async () => {
    const cfg = makeConfig({
      virtualKeys: {
        "sk-test-search": {
          id: "sk-test-search",
          name: "Test",
          enabled: true,
          allowedModels: ["*"],
          createdAt: "2026-12-01T00:00:00.000Z",
          totalRequests: 0,
        },
      },
    });
    const env = makeEnv(
      { "admin:config": JSON.stringify(cfg) },
      { TAVILY_API_KEY: "tvly-test" },
    );
    const res = await app.request(
      "/v1/search",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer sk-test-search",
        },
        body: JSON.stringify({ query: "cats", type: "image" }),
      },
      env,
    );
    expect(res.status).toBe(400);
    const json = (await res.json()) as any;
    expect(json?.error?.type).toBe("invalid_request_error");
    expect(json?.error?.code).toBe("unsupported_search_type");
  });

  it("caps Tavily results to limit and puts AI summary in top-level answer", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          answer: "AI synthesized summary",
          results: [
            { title: "One", url: "https://a.example", content: "c1", score: 0.9 },
            { title: "Two", url: "https://b.example", content: "c2", score: 0.8 },
            { title: "Three", url: "https://c.example", content: "c3", score: 0.7 },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    const cfg = makeConfig({
      searchConfig: {
        activeProvider: "auto",
        tavilyApiKey: "tvly-test",
        searchOrder: ["tavily"],
        disabledSearchProviders: [],
      },
    });
    const env = makeEnv(
      { "admin:config": JSON.stringify(cfg) },
      { TAVILY_API_KEY: "tvly-test" },
    );
    const out = await dispatchSearch({ query: "test", limit: 2, provider: "tavily" }, env);
    expect(out.results.length).toBe(2);
    expect(out.answer).toBe("AI synthesized summary");
  });
});

describe("/v1/web/fetch content cap", () => {
  it("caps oversized content to 50,000 chars by default and marks truncated + original_length", async () => {
    const huge = "line of text\n".repeat(10_000); // 130,000 chars
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(huge, { status: 200, headers: { "Content-Type": "text/plain" } }),
    );
    const cfg = makeConfig({
      searchConfig: { activeProvider: "auto", fetchOrder: ["jina-reader"], disabledFetchProviders: [] },
    });
    const env = makeEnv({}, { JINA_API_KEY: "jina-test" });
    const { response } = await dispatchFetchCascade(env, cfg, "https://example.com/huge", ["jina-reader"]);
    expect(response.truncated).toBe(true);
    expect(response.original_length).toBe(huge.length);
    expect(response.content.length).toBeLessThanOrEqual(FETCH_DEFAULT_MAX_CHARS);
  });
});
