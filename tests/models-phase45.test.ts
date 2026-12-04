import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import {
  invalidateCache,
  mutateAdminConfig,
  setStoredProviderCredentials,
} from "@/admin/store";
import { enabledTargets, listBodyFor, routeTargetsFor } from "@/admin/modelRoutes";
import { ROUTE_PREFIX, compileTargets, readGroups } from "@/models/compile";
import { resetRouteCaches } from "@/models/routeCache";
import { resetReadPathStats, readPathStats } from "@/models/readPath";
import type { DictKv } from "@/models/dict";
import type { EnvBindings } from "@/types/provider";

/**
 * Phase 4.5: chat consumes compiled routes, one `model:groups` key, built-in
 * models compiled, 64 KB model peek, `?kind=` with a comma.
 */

function createMockEnv() {
  const data = new Map<string, string>();
  const get = (key: string | string[]) =>
    Array.isArray(key)
      ? (() => {
          const out = new Map<string, string | null>();
          for (const k of key) out.set(k, data.get(k) ?? null);
          return out;
        })()
      : (data.get(key) ?? null);
  const put = async (key: string, value: string) => {
    data.set(key, value);
  };
  const kv = { get, put } as unknown as DictKv;
  const env = {
    AUTH_TOKEN: "master-secret-1234",
    OMNI_KEYS: {
      get,
      put,
      delete: async (key: string) => {
        data.delete(key);
      },
    } as unknown as KVNamespace,
    OMNI_CACHE: { get: async () => null, put: async () => {}, delete: async () => {} } as unknown as KVNamespace,
  } as unknown as EnvBindings;
  return { env, kv, data };
}

const auth = { Authorization: "Bearer master-secret-1234", "Content-Type": "application/json" };

beforeEach(() => {
  invalidateCache();
  resetRouteCaches();
  resetReadPathStats();
});
afterEach(() => vi.unstubAllGlobals());

describe("KV write budget", () => {
  it("Add Model is 5 writes and Sync(30) is ~63 (no per-group keys)", async () => {
    const data = new Map<string, string>();
    const keys: string[] = [];
    const get = async (k: any) =>
      Array.isArray(k)
        ? (() => {
            const m = new Map<string, string | null>();
            for (const x of k) m.set(x, data.get(x) ?? null);
            return m;
          })()
        : (data.get(k) ?? null);
    const kv = { get, put: async (k: string, v: string) => { keys.push(k); data.set(k, v); } } as unknown as DictKv;

    await compileTargets(kv, [{ providerId: "river", modelId: "deepseek-ai/DeepSeek-V4.1-Flash" }]);
    expect(keys.length).toBe(5);
    expect(keys).toContain("model:meta");
    expect(keys).toContain("model:groups");
    expect(keys.some((k) => k.startsWith("model:group:"))).toBe(false);

    const syncKeys: string[] = [];
    const syncKv = {
      get,
      put: async (k: string, v: string) => { syncKeys.push(k); data.set(k, v); },
    } as unknown as DictKv;
    await compileTargets(
      syncKv,
      Array.from({ length: 30 }, (_, i) => ({ providerId: "acme", modelId: `sync-${i}` })),
    );
    expect(syncKeys.length).toBeLessThanOrEqual(65);
  });

  it("stores every bare group in one key and no pinned group", async () => {
    const { kv, data } = createMockEnv();
    await compileTargets(kv, [
      { providerId: "groq", modelId: "m1" },
      { providerId: "cerebras", modelId: "m1" },
    ]);
    const groups = await readGroups(kv);
    expect(Object.keys(groups)).toEqual(["m1"]);
    expect(groups.m1).toHaveLength(2);
    expect(data.has("model:group:m1")).toBe(false);
  });
});

describe("chat uses the compiled route", () => {
  async function seed(env: EnvBindings, data: Map<string, string>) {
    data.set("model:meta", JSON.stringify({ "m-shared": [1, 0, 0, 4, 1] }));
    data.set("model:groups", JSON.stringify({ "m-shared": [{ p: "groq", u: "up-b" }, { p: "cerebras", u: "up-a" }] }));
    await mutateAdminConfig(env, (cfg) => {
      cfg.providerStates = { ...(cfg.providerStates || {}), groq: { enabled: true }, cerebras: { enabled: true } };
    });
    await setStoredProviderCredentials(env, "groq", [{ apiKey: "gsk" }]);
    await setStoredProviderCredentials(env, "cerebras", [{ apiKey: "csk" }]);
    invalidateCache();
    // Compiled route: groq first, cerebras fallback.
    data.set(
      `${ROUTE_PREFIX}m-shared`,
      JSON.stringify({ k: 1, c: 0, x: 0, g: "m-shared", t: [["groq", "up-b"], ["cerebras", "up-a"]] }),
    );
  }

  it("forwards to the first route target in order and falls back on 5xx", async () => {
    const { env, data } = createMockEnv();
    await seed(env, data);
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request) => {
        calls.push(String(url));
        if (String(url).includes("groq")) return new Response("boom", { status: 500 });
        return new Response(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "ok" } }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );

    const res = await app.request(
      "/v1/chat/completions",
      { method: "POST", headers: auth, body: JSON.stringify({ model: "m-shared", messages: [{ role: "user", content: "hi" }] }) },
      env,
    );
    expect(res.status).toBe(200);
    expect(calls.length).toBe(2);
    expect(calls[0]).toContain("groq");
    expect(calls[1]).toContain("cerebras");
    // The route's upstream id `up-b` became the model name; the base URL is the
    // provider's own endpoint (Groq), as before.
    expect(calls[1]).toContain("cerebras");
  });

  it("blocks a non-chat model on the chat endpoint", async () => {
    const { env, data } = createMockEnv();
    data.set("model:meta", JSON.stringify({ rr: [64, 0, 0, 4, 1] }));
    data.set(`${ROUTE_PREFIX}rr`, JSON.stringify({ k: 64, c: 0, x: 0, g: "rr", t: [["cf", "@cf/baai/bge-reranker-v2-m3"]] }));
    const res = await app.request(
      "/v1/chat/completions",
      { method: "POST", headers: auth, body: JSON.stringify({ model: "rr", messages: [{ role: "user", content: "hi" }] }) },
      env,
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.code).toBe("model_not_supported_on_endpoint");
  });

  it("/v1/messages keeps the legacy transform but is still kind-gated", async () => {
    const { env, data } = createMockEnv();
    data.set("model:meta", JSON.stringify({ rr: [64, 0, 0, 4, 1] }));
    data.set(`${ROUTE_PREFIX}rr`, JSON.stringify({ k: 64, c: 0, x: 0, g: "rr", t: [["cf", "x"]] }));
    const res = await app.request(
      "/v1/messages",
      { method: "POST", headers: auth, body: JSON.stringify({ model: "rr", messages: [{ role: "user", content: "hi" }], max_tokens: 5 }) },
      env,
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.code).toBe("model_not_supported_on_endpoint");
  });

  it("an unknown chat model falls back to the legacy cascade without consuming the body", async () => {
    const { env, data } = createMockEnv();
    data.set("model:meta", JSON.stringify({ other: [1, 0, 0, 4, 1] }));
    const res = await app.request(
      "/v1/chat/completions",
      { method: "POST", headers: auth, body: JSON.stringify({ model: "nope", messages: [{ role: "user", content: "hi" }] }) },
      env,
    );
    // The legacy path answers (model_not_found here), never an internal error.
    expect(res.status).toBe(400);
    expect(readPathStats().legacyFallbacks).toBeGreaterThan(0);
  });
});

describe("built-in models are eligible for compile", () => {
  it("enabledTargets includes the registry catalog", async () => {
    const { env } = createMockEnv();
    await mutateAdminConfig(env, (cfg) => {
      cfg.providerStates = { ...(cfg.providerStates || {}), gemini: { enabled: true } };
    });
    const cfg = (await import("@/admin/store")).getAdminConfig;
    const config = await cfg(env);
    const targets = enabledTargets(config, "gemini").map((t) => t.modelId);
    expect(targets).toContain("gemini-3.8-flash");
    // `routeTargetsFor` is the config-side view (admin-added + modelStates).
    expect(routeTargetsFor(config, "gemini").models.length).toBe(0);
  });

  it("sync compiles built-in models so /v1/models does not lose them", async () => {
    const { env, data } = createMockEnv();
    await mutateAdminConfig(env, (cfg) => {
      cfg.providerStates = { ...(cfg.providerStates || {}), gemini: { enabled: true } };
    });
    invalidateCache();
    const res = await app.request(
      "/api/admin/models/sync",
      { method: "POST", headers: auth, body: JSON.stringify({ provider: "gemini" }) },
      env,
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as { processed: number };
    expect(json.processed).toBeGreaterThan(0);
    expect(data.get("model:list:all")).toContain("gemini");
  });
});

describe("?kind= accepts a comma list", () => {
  it("merges the requested kinds", async () => {
    const { env, data } = createMockEnv();
    data.set("model:list:chat", JSON.stringify([JSON.stringify({ id: "c", kind: 1 })]));
    data.set("model:list:decision", JSON.stringify([JSON.stringify({ id: "d", kind: 32 })]));
    // Compiled lists are authoritative only after a built-in Sync.
    data.set("model:synced", "1");
    const res = await app.request("/v1/models?kind=chat,decision", { headers: auth }, env);
    expect(res.headers.get("x-edgerouter-models")).toBe("routes");
    const body = (await res.json()) as { data: unknown[] };
    // Single-kind lists splice fragments; a merged list returns objects.
    const idOf = (entry: unknown) => {
      const value = typeof entry === "string" ? JSON.parse(entry) : entry;
      return (value as { id: string }).id;
    };
    expect(body.data.map(idOf).sort()).toEqual(["c", "d"]);
  });
});

describe("64 KB model peek", () => {
  it("finds the model after a long tools array", async () => {
    const { peekModelName } = await import("@/models/routeCache");
    const tools = Array.from({ length: 400 }, (_, i) => ({
      type: "function",
      function: { name: `f${i}`, description: "x".repeat(120), parameters: { type: "object" } },
    }));
    const payload = JSON.stringify({ tools, messages: [{ role: "user", content: "hi" }], model: "late-model" });
    const req = new Request("https://x/v1/chat/completions", { method: "POST", body: payload });
    const { model, body } = await peekModelName(req);
    expect(model).toBe("late-model");
    expect(await new Response(body!).text()).toBe(payload);
  });
});

describe("listBodyFor", () => {
  it("derives the chat list from all", async () => {
    const { env, data } = createMockEnv();
    data.set("model:list:all", JSON.stringify([JSON.stringify({ id: "c", kind: 1 }), JSON.stringify({ id: "e", kind: 2 })]));
    const body = await listBodyFor(env, "chat");
    expect(JSON.parse(body!).map((f: string) => JSON.parse(f).id)).toEqual(["c"]);
  });
});
