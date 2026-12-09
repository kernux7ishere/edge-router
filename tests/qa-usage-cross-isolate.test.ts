import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Live: `?debug=1` (a different isolate) showed no daily key at all after 200
 * chats, while the isolate that served the chat had an in-memory floor. A
 * write must land in KV and be readable from a DIFFERENT isolate — in-memory
 * state must never be the only place a request is counted.
 */

function memoryKv() {
  const store = new Map<string, string>();
  const kv = {
    get: async (k: string | string[]) =>
      Array.isArray(k) ? new Map(k.map((n) => [n, store.get(n) ?? null])) : (store.get(k) ?? null),
    put: async (k: string, v: string, _o?: { expirationTtl?: number }) => {
      store.set(k, v);
    },
    delete: async (k: string) => {
      store.delete(k);
    },
    list: async ({ prefix }: { prefix: string }) => ({
      keys: [...store.keys()].filter((n) => n.startsWith(prefix)).map((name) => ({ name })),
      list_complete: true,
      cursor: undefined,
    }),
  };
  return { store, kv: kv as unknown as KVNamespace };
}

const envOf = (kv: KVNamespace) => ({ OMNI_CACHE: kv, OMNI_KEYS: kv }) as never;

beforeEach(() => vi.resetModules());
afterEach(() => vi.unstubAllGlobals());

describe("usage is a cross-isolate property, not in-memory", () => {
  it("a custom-provider chat records under the CALLER, not the provider id", async () => {
    const { store, kv } = memoryKv();
    const writer = await import("@/routing/costTracker");
    writer.resetUsageThrottle();
    const principal = { kind: "master", id: "master" } as never;
    // A custom provider price object, exactly what pricedArgs builds.
    await writer.recordUsage(envOf(kv), principal, "river", 100, 20, {
      costPerMillionInput: 0.5,
      costPerMillionOutput: 1.5,
    });
    // The key must be under the caller.
    expect([...store.keys()].some((k) => k.startsWith("usage:master:day:"))).toBe(true);
    expect([...store.keys()].some((k) => k.startsWith("usage:river:"))).toBe(false);

    // A DIFFERENT isolate (fresh module state, same KV) must see it.
    vi.resetModules();
    const reader = await import("@/routing/costTracker");
    const summary = await reader.getUsageSummary(envOf(kv), "master");
    expect(summary.daily).toMatchObject({ requestCount: 1, promptTokens: 100, completionTokens: 20 });
    expect(summary.daily!.estimatedCostUsd).toBeGreaterThan(0);
  });

  it("a virtual key's chat is readable from another isolate by its id", async () => {
    const { store, kv } = memoryKv();
    const key = "sk-cross-isolate";
    const writer = await import("@/routing/costTracker");
    writer.resetUsageThrottle();
    await writer.recordUsage(envOf(kv), { kind: "virtual", id: key } as never, "groq", 7, 3);
    expect([...store.keys()].some((k) => k.startsWith(`usage:${key}:day:`))).toBe(true);
    vi.resetModules();
    const reader = await import("@/routing/costTracker");
    expect((await reader.getUsageSummary(envOf(kv), key)).daily).toMatchObject({ requestCount: 1, promptTokens: 7 });
  });
});

describe("a real chat through a custom provider", () => {
  it("leaves a usage key the caller's own rows can see", async () => {
    const { store, kv } = memoryKv();
    const app = (await import("@/index")).default;
    const env = {
      AUTH_TOKEN: "m",
      OMNI_KEYS: kv,
      OMNI_CACHE: kv,
    } as never;
    const H = { Authorization: "Bearer m", "Content-Type": "application/json" };
    // Register a custom provider (river) with a base URL.
    await app.request(
      "/api/admin/providers",
      { method: "POST", headers: H, body: JSON.stringify({ id: "river", name: "River", baseUrl: "http://127.0.0.1:9/v1", apiKeys: ["k"], models: ["deepseek-ai/DeepSeek-V4.1-Flash"] }) },
      env,
    );
    vi.stubGlobal("fetch", async () =>
      new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "hi" } }], usage: { prompt_tokens: 11, completion_tokens: 4 } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const chatRes = await app.request(
      "/v1/chat/completions",
      { method: "POST", headers: H, body: JSON.stringify({ model: "river/deepseek-ai/DeepSeek-V4.1-Flash", messages: [{ role: "user", content: "hi" }] }) },
      env,
    );
    const chatText = await chatRes.text();
    expect(chatRes.status, chatText.slice(0, 300)).toBe(200);
    const usageKeys = [...store.keys()].filter((k) => k.includes("usage"));
    expect(usageKeys, `keys: ${usageKeys.join(" | ")}`).toContainEqual(expect.stringMatching(/^usage:master:day:/));
  });
});

describe("a shard KV list cannot see is still read", () => {
  it("uses the writer's shard pointer when list lags", async () => {
    const { store, kv } = memoryKv();
    const writer = await import("@/routing/costTracker");
    writer.resetUsageThrottle();
    await writer.recordUsage(envOf(kv), { kind: "master", id: "master" } as never, "groq", 12, 3);
    // Simulate a remote colo whose `list` has not caught up: hide the shards
    // from list while `get` still works.
    const blind = {
      get: (k: string | string[]) => (kv as any).get(k),
      put: (kv as any).put,
      delete: async () => {},
      list: async () => ({ keys: [], list_complete: true, cursor: undefined }),
    } as unknown as KVNamespace;
    vi.resetModules();
    const reader = await import("@/routing/costTracker");
    const summary = await reader.getUsageSummary(envOf(blind), "master");
    expect(summary.daily).toMatchObject({ requestCount: 1, promptTokens: 12, completionTokens: 3 });
    void store;
  });
});
