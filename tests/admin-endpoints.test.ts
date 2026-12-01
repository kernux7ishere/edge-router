import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import { invalidateCache, setStoredProviderCredentials } from "@/admin/store";
import { __resetKeyPoolStateForTests, selectActiveCredential } from "@/routing/keyPool";
import type { EnvBindings } from "@/types/provider";

function createMockEnv(): { env: EnvBindings; kvStore: Record<string, string> } {
  const kvStore: Record<string, string> = {};
  const env: EnvBindings = {
    AUTH_TOKEN: "master-secret-1234",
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
    ASSETS: {
      fetch: async () => new Response("<html>SPA</html>", { status: 200, headers: { "Content-Type": "text/html" } }),
    } as unknown as Fetcher,
  };
  return { env, kvStore };
}

const authHeaders = {
  Authorization: "Bearer master-secret-1234",
  "Content-Type": "application/json",
};

describe("Admin API & SPA Assets Routing", () => {
  beforeEach(() => {
    invalidateCache();
    __resetKeyPoolStateForTests();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("creates, lists, updates, and deletes virtual keys with restricted access and budgets", async () => {
    const { env } = createMockEnv();

    const createRes = await app.request(
      "/api/admin/virtual-keys",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          name: "CI Runner",
          restricted: true,
          allowedModels: ["groq/*"],
          rpmLimit: 30,
          dailyBudgetUsd: 5.5,
          monthlyBudgetUsd: 50,
        }),
      },
      env
    );
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as {
      ok: boolean;
      key: {
        id: string;
        key: string;
        restricted: boolean;
        allowedModels: string[];
        rpmLimit: number;
        dailyBudgetUsd?: number;
        monthlyBudgetUsd?: number;
      };
    };
    expect(created.ok).toBe(true);
    expect(created.key.key).toMatch(/^sk-(?!vr-|er-)[0-9a-f]{24}$/);
    expect(created.key.restricted).toBe(true);
    expect(created.key.allowedModels).toEqual(["groq/*"]);
    expect(created.key.rpmLimit).toBe(30);
    expect(created.key.dailyBudgetUsd).toBe(5.5);
    expect(created.key.monthlyBudgetUsd).toBe(50);

    const createdKeyId = created.key.id;
  expect(createdKeyId).toMatch(/^sk-(?!vr-|er-)[0-9a-f]{24}$/);

  // Newly generated `sk-` keys authenticate exactly like legacy `sk-vr-` keys.
  const authWithNewKey = await app.request(
  "/v1/models",
  { headers: { Authorization: `Bearer ${createdKeyId}` } },
  env
  );
  expect(authWithNewKey.status).toBe(200);

  const listRes = await app.request("/api/admin/virtual-keys", { headers: authHeaders }, env);
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as {
      keys: Array<{
        id: string;
        key: string;
        restricted: boolean;
        allowedModels: string[];
        dailyBudgetUsd?: number;
        monthlyBudgetUsd?: number;
      }>;
    };
    expect(listed.keys).toHaveLength(1);
    expect(listed.keys[0].key).toBe(created.key.key);
    expect(listed.keys[0].restricted).toBe(true);
    expect(listed.keys[0].dailyBudgetUsd).toBe(5.5);
    expect(listed.keys[0].monthlyBudgetUsd).toBe(50);

    const patchRes = await app.request(
      `/api/admin/virtual-keys/${created.key.id}`,
      {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({
          enabled: false,
          restricted: false,
          allowedModels: ["*"],
          dailyBudgetUsd: null,
          monthlyBudgetUsd: 100,
        }),
      },
      env
    );
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as {
      key: {
        enabled: boolean;
        restricted: boolean;
        allowedModels: string[];
        dailyBudgetUsd?: number;
        monthlyBudgetUsd?: number;
      };
    };
    expect(patched.key.enabled).toBe(false);
    expect(patched.key.restricted).toBe(false);
    expect(patched.key.allowedModels).toEqual(["*"]);
    expect(patched.key.dailyBudgetUsd).toBeUndefined();
    expect(patched.key.monthlyBudgetUsd).toBe(100);

    const delRes = await app.request(
      `/api/admin/virtual-keys/${created.key.id}`,
      { method: "DELETE", headers: authHeaders },
      env
    );
    expect(delRes.status).toBe(200);
  });

  it("returns Antigravity OAuth authorize URL JSON for master admin", async () => {
    const { env } = createMockEnv();

    const unauthRes = await app.request("/api/oauth/antigravity/authorize-url", {}, env);
    expect(unauthRes.status).toBe(401);

    const res = await app.request(
      "/api/oauth/antigravity/authorize-url",
      { headers: authHeaders },
      env
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      ok: boolean;
      authUrl: string;
      state: string;
      redirectUri: string;
    };
    expect(data.ok).toBe(true);
    expect(data.state).toBeTruthy();
    expect(data.redirectUri).toBe("http://127.0.0.1:443/callback");
    expect(data.authUrl).toContain("accounts.google.com");
    expect(data.authUrl).toContain(encodeURIComponent(data.state));
  });

  it("deletes an Antigravity account by the id returned from status", async () => {
    const { env } = createMockEnv();
    await setStoredProviderCredentials(env, "antigravity", [
      {
        apiKey: JSON.stringify({
          refresh_token: "rt-one",
          project_id: "proj-1",
          email: "one@example.com",
          connected_at: "2026-01-01T00:00:00.000Z",
        }),
      },
      {
        apiKey: JSON.stringify({
          refresh_token: "rt-two",
          project_id: "proj-2",
          email: "two@example.com",
          connected_at: "2026-01-02T00:00:00.000Z",
        }),
      },
    ]);

    const statusRes = await app.request("/api/admin/antigravity/status", { headers: authHeaders }, env);
    expect(statusRes.status).toBe(200);
    const status = (await statusRes.json()) as {
      accounts: Array<{ id: string; email: string }>;
    };
    expect(status.accounts).toHaveLength(2);
    const target = status.accounts.find((a) => a.email === "one@example.com");
    expect(target).toBeTruthy();

    const delRes = await app.request(
      `/api/admin/antigravity/accounts?id=${encodeURIComponent(target!.id)}`,
      { method: "DELETE", headers: authHeaders },
      env
    );
    expect(delRes.status).toBe(200);
    const deleted = (await delRes.json()) as {
      ok: boolean;
      removed: number;
      accountCount: number;
      accounts: Array<{ email: string }>;
    };
    expect(deleted.ok).toBe(true);
    expect(deleted.removed).toBe(1);
    expect(deleted.accountCount).toBe(1);
    expect(deleted.accounts.map((a) => a.email)).toEqual(["two@example.com"]);
  });

  it("deletes provider keys by index without exposing cleartext keys", async () => {
    const { env } = createMockEnv();

    await app.request(
      "/api/admin/providers/groq/keys",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ keys: ["gsk_first_key_1111", "gsk_second_key_2222"] }),
      },
      env
    );

    const delRes = await app.request(
      "/api/admin/providers/groq/keys",
      {
        method: "DELETE",
        headers: authHeaders,
        body: JSON.stringify({ index: 0 }),
      },
      env
    );
    expect(delRes.status).toBe(200);
    const body = (await delRes.json()) as { keyCount: number; keys: string[] };
    expect(body.keyCount).toBe(1);
    expect(body.keys[0]).toBe("gsk_****2222");
  });

  it("preserves stored search API keys when masked values are submitted", async () => {
    const { env } = createMockEnv();

    const saveRes = await app.request(
      "/api/admin/search",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ activeProvider: "tavily", tavilyApiKey: "tvly-real-secret-9876" }),
      },
      env
    );
    expect(saveRes.status).toBe(200);
    const saved = (await saveRes.json()) as { searchConfig: { tavilyApiKey: string } };
    expect(saved.searchConfig.tavilyApiKey).toBe("tvly****9876");

    const updateRes = await app.request(
      "/api/admin/search",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ activeProvider: "auto", tavilyApiKey: "tvly****9876" }),
      },
      env
    );
    expect(updateRes.status).toBe(200);
    const updated = (await updateRes.json()) as { searchConfig: { tavilyApiKey: string } };
    expect(updated.searchConfig.tavilyApiKey).toBe("tvly****9876");
  });

  it("exposes search and web-fetch providers as first-class provider entries", async () => {
    const { env } = createMockEnv();

    const keyRes = await app.request(
      "/api/admin/providers/tavily/keys",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ keys: ["tvly-provider-secret"] }),
      },
      env
    );
    expect(keyRes.status).toBe(200);

    const configRes = await app.request(
      "/api/admin/config",
      { headers: authHeaders },
      env
    );
    expect(configRes.status).toBe(200);
    const body = (await configRes.json()) as {
      providers: Array<{
        id: string;
        category?: string;
        providerType?: string;
        keyCount: number;
        requiresKey?: boolean;
        supportsApiKey?: boolean;
        keys: string[];
      }>;
    };

    const tavily = body.providers.find((p) => p.id === "tavily");
    expect(tavily).toBeDefined();
    expect(tavily?.category).toBe("search");
    expect(tavily?.providerType).toBe("search");
    expect(tavily?.keyCount).toBe(1);
    expect(tavily?.keys[0]).toBe("tvly****cret");

    const searxng = body.providers.find((p) => p.id === "searxng");
    expect(searxng?.category).toBe("search");
    expect(searxng?.requiresKey).toBe(false);

    const jina = body.providers.find((p) => p.id === "jina-reader");
    expect(jina?.category).toBe("fetch");
    expect(jina?.providerType).toBe("fetch");
    expect(jina?.supportsApiKey).toBe(true);
  });

  it("dispatches /v1/search using provider credentials", async () => {
    const { env } = createMockEnv();
    await setStoredProviderCredentials(env, "serper", [{ apiKey: "serper-test-key" }]);
    invalidateCache();

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("google.serper.dev")) {
        return new Response(
          JSON.stringify({
            organic: [{ title: "Provider Result", link: "https://example.com", snippet: "ok" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await app.request(
      "/v1/search",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ query: "edge router", provider: "serper" }),
      },
      env
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      provider: string;
      results: Array<{ title: string; url: string }>;
      total_results: number;
    };
    expect(body.provider).toBe("serper");
    expect(body.total_results).toBe(1);
    expect(body.results[0]).toEqual({
      title: "Provider Result",
      url: "https://example.com",
      content: "ok",
      engine: "serper",
    });
  });

  it("toggles individual models and serves SPA assets on non-API routes", async () => {
    const { env } = createMockEnv();

    const toggleRes = await app.request(
      "/api/admin/models/toggle",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ provider: "groq", model: "llama-3.3-70b-versatile", enabled: false }),
      },
      env
    );
    expect(toggleRes.status).toBe(200);
    const toggleJson = (await toggleRes.json()) as { enabled: boolean };
    expect(toggleJson.enabled).toBe(false);

    const spaRes = await app.request("/providers", {}, env);
    expect(spaRes.status).toBe(200);
    expect(await spaRes.text()).toContain("SPA");

    const quotaSpaRes = await app.request("/quota", {}, env);
    expect(quotaSpaRes.status).toBe(200);
    expect(await quotaSpaRes.text()).toContain("SPA");

    const unknownApiRes = await app.request("/api/nonexistent", {}, env);
    expect(unknownApiRes.status).toBe(404);
  });

  it("validates provider API keys via POST /api/admin/providers/:id/validate", async () => {
    const { env } = createMockEnv();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const auth = (init?.headers as Record<string, string> | undefined)?.Authorization || "";
        if (String(url).includes("api.groq.com/openai/v1/models")) {
          if (auth === "Bearer gsk_valid_key") {
            return new Response(JSON.stringify({ data: [{ id: "llama-3.3-70b-versatile" }] }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          return new Response(JSON.stringify({ error: { message: "Invalid API Key" } }), {
            status: 401,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (String(url).includes("openrouter.ai/api/v1/key")) {
          return new Response(JSON.stringify({ error: { message: "Invalid credentials" } }), {
            status: 401,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (String(url).includes("bedrock-runtime.us-east-1.amazonaws.com")) {
          return new Response(JSON.stringify({ message: "Invalid token" }), {
            status: 403,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("{}", { status: 404 });
      })
    );

    const okRes = await app.request(
      "/api/admin/providers/groq/validate",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ apiKey: "gsk_valid_key" }),
      },
      env
    );
    expect(okRes.status).toBe(200);
    expect(((await okRes.json()) as { valid: boolean }).valid).toBe(true);

    const badRes = await app.request(
      "/api/admin/providers/groq/validate",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ apiKey: "gsk_bad_key" }),
      },
      env
    );
    expect(badRes.status).toBe(200);
    expect(((await badRes.json()) as { valid: boolean }).valid).toBe(false);

    const badOpenRouter = await app.request(
      "/api/admin/providers/openrouter/validate",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ apiKey: "123" }),
      },
      env
    );
    expect(badOpenRouter.status).toBe(200);
    expect(((await badOpenRouter.json()) as { valid: boolean }).valid).toBe(false);

    const badBedrock = await app.request(
      "/api/admin/providers/bedrock/validate",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ apiKey: "123" }),
      },
      env
    );
    expect(badBedrock.status).toBe(200);
    expect(((await badBedrock.json()) as { valid: boolean }).valid).toBe(false);
  });

  it("stores named and prioritized provider keys, normalizes contiguous priorities, and respects priority in keyPool", async () => {
    const { env } = createMockEnv();

    const addRes = await app.request(
      "/api/admin/providers/groq/keys",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          credentials: [
            { name: "Backup Key", apiKey: "gsk_backup_key_1111", priority: 5 },
            { name: "Primary Key", apiKey: "gsk_primary_key_2222", priority: 1 },
          ],
        }),
      },
      env
    );
    expect(addRes.status).toBe(200);
    const added = (await addRes.json()) as {
      credentials: Array<{ id: string; name: string; priority: number; enabled: boolean }>;
    };
    expect(added.credentials).toHaveLength(2);
    expect(added.credentials.map((c) => c.priority)).toEqual([1, 2]);

    // Priority 1 key should be selected first
    const firstSelected = await selectActiveCredential(env, "groq");
    expect(firstSelected.apiKey).toBe("gsk_primary_key_2222");

    // Disable Primary Key -> Backup Key should be selected
    const primaryCred = added.credentials.find((c) => c.name === "Primary Key")!;
    const patchRes = await app.request(
      "/api/admin/providers/groq/keys",
      {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({ id: primaryCred.id, enabled: false }),
      },
      env
    );
    expect(patchRes.status).toBe(200);

    const afterDisable = await selectActiveCredential(env, "groq");
    expect(afterDisable.apiKey).toBe("gsk_backup_key_1111");
  });

  it("lists quota connections and fetches DeepSeek & Groq quotas", async () => {
    const { env } = createMockEnv();

    await app.request(
      "/api/admin/providers/deepseek/keys",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          credentials: [{ name: "DS Main", apiKey: "sk-ds-test-1234", priority: 1 }],
        }),
      },
      env
    );
    await app.request(
      "/api/admin/providers/groq/keys",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          credentials: [{ name: "Groq Main", apiKey: "gsk_test_5678", priority: 1 }],
        }),
      },
      env
    );

    const listRes = await app.request("/api/admin/quotas", { headers: authHeaders }, env);
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      connections: Array<{ provider: string; name: string; quotaSupported: boolean }>;
    };
    expect(listJson.connections.some((c) => c.provider === "deepseek" && c.name === "DS Main")).toBe(true);
    expect(listJson.connections.some((c) => c.provider === "groq" && c.name === "Groq Main")).toBe(true);

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes("api.deepseek.com/user/balance")) {
          return new Response(
            JSON.stringify({
              is_available: true,
              balance_infos: [{ currency: "USD", total_balance: "12.50" }],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (String(url).includes("api.groq.com/openai/v1/models")) {
          return new Response(JSON.stringify({ data: [] }), {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "x-ratelimit-limit-requests": "14400",
              "x-ratelimit-remaining-requests": "14000",
              "x-ratelimit-reset-requests": "1m30s",
            },
          });
        }
        return new Response("{}", { status: 404 });
      })
    );

    const dsQuotaRes = await app.request(
      "/api/admin/quotas/fetch",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ provider: "deepseek", index: 0 }),
      },
      env
    );
    expect(dsQuotaRes.status).toBe(200);
    const dsQuota = (await dsQuotaRes.json()) as {
      quotas: Array<{ name: string; total: number; isCreditBalance?: boolean }>;
    };
    expect(dsQuota.quotas[0].name).toBe("Balance (USD)");
    expect(dsQuota.quotas[0].total).toBe(12.5);
    expect(dsQuota.quotas[0].isCreditBalance).toBe(true);

    const groqQuotaRes = await app.request(
      "/api/admin/quotas/fetch",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ provider: "groq", index: 0 }),
      },
      env
    );
    expect(groqQuotaRes.status).toBe(200);
    const groqQuota = (await groqQuotaRes.json()) as {
      quotas: Array<{ name: string; used: number; total: number }>;
    };
    expect(groqQuota.quotas[0].name).toBe("Requests");
    expect(groqQuota.quotas[0].used).toBe(400);
    expect(groqQuota.quotas[0].total).toBe(14400);
  });

  it("toggles circuit breakers globally and per provider", async () => {
    const { env } = createMockEnv();

    const initialRes = await app.request("/api/admin/circuits", { headers: authHeaders }, env);
    expect(initialRes.status).toBe(200);
    const initial = (await initialRes.json()) as {
      globalEnabled: boolean;
      circuits: Array<{ provider: string; enabled: boolean }>;
    };
    expect(initial.globalEnabled).toBe(true);
    expect(initial.circuits.find((c) => c.provider === "groq")?.enabled).toBe(true);

    const toggleProvRes = await app.request(
      "/api/admin/circuits/groq/toggle",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ enabled: false }),
      },
      env
    );
    expect(toggleProvRes.status).toBe(200);
    expect(((await toggleProvRes.json()) as { enabled: boolean }).enabled).toBe(false);

    const toggleGlobalRes = await app.request(
      "/api/admin/circuits/toggle",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ enabled: false }),
      },
      env
    );
    expect(toggleGlobalRes.status).toBe(200);
    expect(((await toggleGlobalRes.json()) as { globalEnabled: boolean }).globalEnabled).toBe(false);

    const afterRes = await app.request("/api/admin/circuits", { headers: authHeaders }, env);
    const after = (await afterRes.json()) as {
      globalEnabled: boolean;
      circuits: Array<{ provider: string; enabled: boolean }>;
    };
    expect(after.globalEnabled).toBe(false);
    expect(after.circuits.every((c) => c.enabled === false)).toBe(true);
  });

  it("replaces outdated models with fresh upstream list on fetch-models", async () => {
    const { env } = createMockEnv();

    await app.request(
      "/api/admin/providers/groq/keys",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ keys: ["gsk_sync_test_1234"] }),
      },
      env
    );

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes("api.groq.com/openai/v1/models")) {
          return new Response(
            JSON.stringify({
              data: [{ id: "llama-3.3-70b-versatile" }, { id: "new-groq-model-2026" }],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response("{}", { status: 404 });
      })
    );

    const syncRes = await app.request(
      "/api/admin/providers/groq/fetch-models",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({}),
      },
      env
    );
    expect(syncRes.status).toBe(200);
    const syncJson = (await syncRes.json()) as { synced: boolean; models: string[] };
    expect(syncJson.synced).toBe(true);
    expect(syncJson.models).toEqual(["llama-3.3-70b-versatile", "new-groq-model-2026"]);

    const cfgRes = await app.request("/api/admin/config", { headers: authHeaders }, env);
    const cfgJson = (await cfgRes.json()) as {
      providers: Array<{ id: string; allModels: string[] }>;
    };
    const groq = cfgJson.providers.find((p) => p.id === "groq")!;
    expect(groq.allModels).toEqual(["llama-3.3-70b-versatile", "new-groq-model-2026"]);
    expect(groq.allModels).not.toContain("llama-3.1-8b-instant");
  });
});
