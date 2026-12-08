import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import { getAdminConfig, invalidateCache, mutateAdminConfig, setStoredProviderCredentials } from "@/admin/store";
import { __resetKeyPoolStateForTests } from "@/routing/keyPool";
import { resetRouteCaches } from "@/models/routeCache";
import { resetSuccessWriteThrottle } from "@/routing/circuitBreaker";
import { resetQuotaCache } from "@/admin/quotaTracker";
import type { EnvBindings } from "@/types/provider";

/**
 * QA-ALL 2026-12-08 — Store / Admin P1 regressions.
 *
 * P1-S2 key delete guard, P1-S3 provider create conflict, P1-S4 provider
 * delete cleanup, P1-S5 combos/test custom provider, P1-S6 fetch-models state,
 * P1-S8 toggle compile result, P1-S11 combo 404, P1-A1/A2 virtual key limits,
 * P2 body validation / settings validation.
 */

const MASTER = "master-secret-1234";
const authHeaders = { Authorization: `Bearer ${MASTER}`, "Content-Type": "application/json" };

function createMockEnv() {
  const keys = new Map<string, string>();
  const cache = new Map<string, string>();
  const kv = (store: Map<string, string>): KVNamespace =>
    ({
      get: async (key: string) => store.get(key) ?? null,
      put: async (key: string, value: string) => {
        store.set(key, value);
      },
      delete: async (key: string) => {
        store.delete(key);
      },
    }) as unknown as KVNamespace;
  const env = {
    AUTH_TOKEN: MASTER,
    OMNI_KEYS: kv(keys),
    OMNI_CACHE: kv(cache),
    ASSETS: {
      fetch: async () => new Response("<html>SPA</html>", { status: 200, headers: { "Content-Type": "text/html" } }),
    } as unknown as Fetcher,
  } as unknown as EnvBindings;
  return { env, keys, cache };
}

async function call(env: EnvBindings, method: string, path: string, body?: string) {
  const res = await app.request(
    `/api/admin${path}`,
    { method, headers: authHeaders, ...(body !== undefined ? { body } : {}) },
    env,
  );
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, json, text };
}

beforeEach(() => {
  invalidateCache();
  resetRouteCaches();
  __resetKeyPoolStateForTests();
  resetSuccessWriteThrottle();
  resetQuotaCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("P1-S2 DELETE /providers/:id/keys", () => {
  it("answers 400 for a missing, empty or malformed body and keeps every key", async () => {
    const { env } = createMockEnv();
    await call(env, "POST", "/providers/groq/keys", JSON.stringify({ keys: ["gsk_one_1111", "gsk_two_2222"] }));

    const missing = await call(env, "DELETE", "/providers/groq/keys");
    expect(missing.status).toBe(400);
    const empty = await call(env, "DELETE", "/providers/groq/keys", "");
    expect(empty.status).toBe(400);
    const emptyObject = await call(env, "DELETE", "/providers/groq/keys", "{}");
    expect(emptyObject.status).toBe(400);
    const truncated = await call(env, "DELETE", "/providers/groq/keys", '{"keys":["gsk_one');
    expect(truncated.status).toBe(400);

    const list = await call(env, "GET", "/config");
    const groq = list.json.providers.find((p: any) => p.id === "groq");
    expect(groq.keyCount).toBe(2);
  });

  it("deletes one key by name and every key only with all:true", async () => {
    const { env } = createMockEnv();
    await call(env, "POST", "/providers/groq/keys", JSON.stringify({ keys: ["gsk_one_1111", "gsk_two_2222"] }));

    const one = await call(env, "DELETE", "/providers/groq/keys", JSON.stringify({ keys: ["gsk_one_1111"] }));
    expect(one.status).toBe(200);
    expect(one.json.keyCount).toBe(1);

    const all = await call(env, "DELETE", "/providers/groq/keys", JSON.stringify({ all: true }));
    expect(all.status).toBe(200);
    expect(all.json.keyCount).toBe(0);
  });
});

describe("P1-S3 POST /providers", () => {
  it("answers 409 for an existing custom provider unless overwrite:true", async () => {
    const { env } = createMockEnv();
    const first = await call(
      env,
      "POST",
      "/providers",
      JSON.stringify({ name: "River", baseUrl: "https://river.example.com/v1", models: ["river-1"] }),
    );
    expect(first.status).toBe(200);
    const id = first.json.id;

    const dup = await call(
      env,
      "POST",
      "/providers",
      JSON.stringify({ name: "river", baseUrl: "https://other.example.com/v1", models: ["other-1"] }),
    );
    expect(dup.status).toBe(409);
    expect(dup.json.error.code).toBe("provider_exists");

    const cfg = await getAdminConfig(env);
    expect(cfg.customProviders[id].baseUrl).toBe("https://river.example.com/v1");
    expect(cfg.customProviders[id].models).toEqual(["river-1"]);

    const overwrite = await call(
      env,
      "POST",
      "/providers",
      JSON.stringify({ name: "river", overwrite: true, baseUrl: "https://other.example.com/v1", models: ["other-1"] }),
    );
    expect(overwrite.status).toBe(200);
    const after = await getAdminConfig(env);
    expect(after.customProviders[id].models).toEqual(["other-1"]);
  });

  it("validates baseUrl, protocol and costs", async () => {
    const { env } = createMockEnv();
    const badUrl = await call(env, "POST", "/providers", JSON.stringify({ name: "x", baseUrl: "ftp://x" }));
    expect(badUrl.status).toBe(400);
    const badProtocol = await call(
      env,
      "POST",
      "/providers",
      JSON.stringify({ name: "x", baseUrl: "https://x.example.com", protocol: "grpc" }),
    );
    expect(badProtocol.status).toBe(400);
    const badCost = await call(
      env,
      "POST",
      "/providers",
      JSON.stringify({ name: "x", baseUrl: "https://x.example.com", costPerMillionInput: Number.NaN }),
    );
    expect(badCost.status).toBe(400);
    const negativeCost = await call(
      env,
      "POST",
      "/providers",
      JSON.stringify({ name: "x", baseUrl: "https://x.example.com", costPerMillionOutput: -1 }),
    );
    expect(negativeCost.status).toBe(400);
  });
});

describe("P1-S4 DELETE /providers/:id cleanup", () => {
  it("drops state slices and compiled routes of the deleted provider", async () => {
    const { env } = createMockEnv();
    const created = await call(
      env,
      "POST",
      "/providers",
      JSON.stringify({ name: "Gone", baseUrl: "https://gone.example.com/v1", models: ["gone-1", "gone-2"] }),
    );
    const id = created.json.id as string;
    await mutateAdminConfig(env, (cfg) => {
      cfg.providerStates[id] = { enabled: true };
      cfg.providerSettings![id] = { keyStrategy: "random" };
      cfg.customModels[id] = ["gone-extra"];
      cfg.removedModels[id] = ["gone-old"];
      cfg.providerProxyUrls![id] = "https://relay.example.com/?url={url}";
      cfg.proxyAssignments![id] = { poolId: "none", strategy: "none" };
    });

    const del = await call(env, "DELETE", `/providers/${id}`);
    expect(del.status).toBe(200);

    const cfg = await getAdminConfig(env);
    expect(cfg.customProviders[id]).toBeUndefined();
    expect(cfg.providerStates[id]).toBeUndefined();
    expect(cfg.providerSettings?.[id]).toBeUndefined();
    expect(cfg.customModels[id]).toBeUndefined();
    expect(cfg.removedModels[id]).toBeUndefined();
    expect(cfg.providerProxyUrls?.[id]).toBeUndefined();
    expect(cfg.proxyAssignments?.[id]).toBeUndefined();
    expect(Object.keys(cfg.modelStates).filter((key) => key.startsWith(`${id}/`))).toEqual([]);
  });
});

describe("P1-S5 POST /combos/test", () => {
  it("resolves a custom provider from the config (no chat traffic needed)", async () => {
    const { env } = createMockEnv();
    await call(env, "POST", "/providers", JSON.stringify({ name: "River", baseUrl: "https://river.example.com/v1" }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: { message: "nope" } }), { status: 401 })),
    );
    const res = await call(
      env,
      "POST",
      "/combos/test",
      JSON.stringify({ targets: [{ provider: "river", model: "river-1" }] }),
    );
    expect(res.status).toBe(200);
    expect(res.json.results).toHaveLength(1);
    // Not the "Provider not found" 404 path.
    expect(res.json.results[0].error).not.toBe("Provider not found");
  });
});

describe("P1-S6 fetch-models keeps state of custom models", () => {
  it("does not delete the state of an admin-added model missing from the upstream list", async () => {
    const { env } = createMockEnv();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ data: [{ id: "upstream-a" }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );
    await mutateAdminConfig(env, (cfg) => {
      cfg.customModels.groq = ["admin-added"];
      cfg.modelStates["groq/admin-added"] = { enabled: false };
      cfg.modelStates["groq/upstream-gone"] = { enabled: false };
    });
    const res = await call(env, "POST", "/providers/groq/fetch-models", JSON.stringify({ apply: true }));
    expect(res.status).toBe(200);
    const cfg = await getAdminConfig(env);
    expect(cfg.modelStates["groq/admin-added"]).toEqual({ enabled: false });
    expect(cfg.modelStates["groq/upstream-gone"]).toBeUndefined();
  });
});

describe("P1-S8 toggles report compile results", () => {
  it("provider toggle returns compiled and ok:false when the compile fails", async () => {
    const { env, keys } = createMockEnv();
    (env as any).OMNI_KEYS = {
      get: async (key: string) => keys.get(key) ?? null,
      put: async (key: string, value: string) => {
        if (key.startsWith("model:")) throw new Error("KV write failed");
        keys.set(key, value);
      },
      delete: async (key: string) => {
        keys.delete(key);
      },
    } as unknown as KVNamespace;
    const res = await call(env, "POST", "/providers/groq/toggle", JSON.stringify({ enabled: true }));
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(false);
    expect(res.json.compiled.ok).toBe(false);
    expect(res.json.compiled.error).toContain("KV write failed");
  });

  it("model toggle returns ok:false when compilation cannot run", async () => {
    const { env, keys } = createMockEnv();
    // A KV whose put always fails makes the compile throw (caught → null).
    const broken = keys;
    (env as any).OMNI_KEYS = {
      get: async (key: string) => broken.get(key) ?? null,
      put: async (key: string, value: string) => {
        if (key.startsWith("model:")) throw new Error("KV write failed");
        broken.set(key, value);
      },
      delete: async (key: string) => {
        broken.delete(key);
      },
    } as unknown as KVNamespace;
    const res = await call(
      env,
      "POST",
      "/models/toggle",
      JSON.stringify({ provider: "groq", model: "llama-3.3-70b-versatile", enabled: true }),
    );
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(false);
    expect(res.json.compiled.error).toContain("KV write failed");
  });
});

describe("P1-S7 model sync distinguishes KV from compile failures", () => {
  it("answers 503 only when OMNI_KEYS is missing", async () => {
    const { env } = createMockEnv();
    (env as any).OMNI_KEYS = undefined;
    const res = await call(env, "POST", "/models/sync", "{}");
    expect(res.status).toBe(503);
    expect(res.json.code).toBe("kv_not_configured");
  });

  it("answers 500 with the compile reason when the compile throws", async () => {
    const { env, keys } = createMockEnv();
    await mutateAdminConfig(env, (cfg) => {
      cfg.providerStates["cloudflare-ai"] = { enabled: true };
    });
    (env as any).OMNI_KEYS = {
      get: async (key: string) => keys.get(key) ?? null,
      put: async (key: string, value: string) => {
        if (key.startsWith("model:")) throw new Error("model store exploded");
        keys.set(key, value);
      },
      delete: async (key: string) => {
        keys.delete(key);
      },
    } as unknown as KVNamespace;
    const res = await call(env, "POST", "/models/sync", JSON.stringify({ provider: "cloudflare-ai" }));
    expect(res.status).toBe(500);
    expect(res.json.code).toBe("compile_failed");
    expect(res.json.error).toContain("model store exploded");
  });
});

describe("P1-S11 combo target mutations", () => {
  it("answers 404 for a missing combo instead of ok", async () => {
    const { env } = createMockEnv();
    const add = await call(env, "POST", "/combos/nope/models", JSON.stringify({ provider: "groq", model: "x" }));
    expect(add.status).toBe(404);
    const del = await call(env, "DELETE", "/combos/nope/models", JSON.stringify({ provider: "groq", model: "x" }));
    expect(del.status).toBe(404);
  });

  it("still mutates an existing combo", async () => {
    const { env } = createMockEnv();
    await call(env, "POST", "/combos", JSON.stringify({ name: "Mine", targets: [{ provider: "groq", model: "a" }] }));
    const add = await call(env, "POST", "/combos/mine/models", JSON.stringify({ provider: "groq", model: "b" }));
    expect(add.status).toBe(200);
    expect(add.json.combo.targets.map((t: any) => t.model)).toEqual(["a", "b"]);
    const del = await call(env, "DELETE", "/combos/mine/models", JSON.stringify({ provider: "groq", model: "a" }));
    expect(del.status).toBe(200);
    expect(del.json.combo.targets.map((t: any) => t.model)).toEqual(["b"]);
  });
});

describe("P1-A1 / P1-A2 virtual keys", () => {
  it("rejects non-positive budgets and non-positive-integer RPM on POST", async () => {
    const { env } = createMockEnv();
    const invalid: Array<Record<string, unknown>> = [
      { dailyBudgetUsd: -5 },
      { monthlyBudgetUsd: 0 },
      { rpmLimit: 0 },
      { rpmLimit: -3 },
      { rpmLimit: 2.5 },
    ];
    for (const body of invalid) {
      const res = await call(env, "POST", "/virtual-keys", JSON.stringify({ name: "k", ...body }));
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    // JSON cannot carry NaN/Infinity: they arrive as null (→ "no limit").
    const nan = await call(env, "POST", "/virtual-keys", JSON.stringify({ name: "k", dailyBudgetUsd: Number.NaN }));
    expect(nan.status).toBe(200);
    expect(nan.json.key.dailyBudgetUsd).toBeUndefined();
  });

  it("rejects them on PATCH too and keeps the previous values", async () => {
    const { env } = createMockEnv();
    const created = await call(env, "POST", "/virtual-keys", JSON.stringify({ name: "k", dailyBudgetUsd: 5 }));
    const id = created.json.key.id;
    const badBudget = await call(env, "PATCH", `/virtual-keys/${id}`, JSON.stringify({ dailyBudgetUsd: -1 }));
    expect(badBudget.status).toBe(400);
    const badRpm = await call(env, "PATCH", `/virtual-keys/${id}`, JSON.stringify({ rpmLimit: 1.5 }));
    expect(badRpm.status).toBe(400);
    const cfg = await getAdminConfig(env);
    expect(cfg.virtualKeys[id].dailyBudgetUsd).toBe(5);
    expect(cfg.virtualKeys[id].rpmLimit).toBeUndefined();

    const ok = await call(env, "PATCH", `/virtual-keys/${id}`, JSON.stringify({ dailyBudgetUsd: null, rpmLimit: 10 }));
    expect(ok.status).toBe(200);
    const after = await getAdminConfig(env);
    expect(after.virtualKeys[id].dailyBudgetUsd).toBeUndefined();
    expect(after.virtualKeys[id].rpmLimit).toBe(10);
  });

  it("strips a wildcard from a restricted allowlist and keeps it for unrestricted keys", async () => {
    const { env } = createMockEnv();
    const restricted = await call(
      env,
      "POST",
      "/virtual-keys",
      JSON.stringify({ name: "r", restricted: true, allowedModels: ["*"] }),
    );
    expect(restricted.status).toBe(200);
    expect(restricted.json.key.allowedModels).toEqual([]);
    expect(restricted.json.key.restricted).toBe(true);

    const unrestricted = await call(env, "POST", "/virtual-keys", JSON.stringify({ name: "u" }));
    expect(unrestricted.json.key.allowedModels).toEqual(["*"]);

    const patched = await call(
      env,
      "PATCH",
      `/virtual-keys/${unrestricted.json.key.id}`,
      JSON.stringify({ restricted: true, allowedModels: ["*", "groq/llama-3.3-70b-versatile"] }),
    );
    expect(patched.status).toBe(200);
    expect(patched.json.key.allowedModels).toEqual(["groq/llama-3.3-70b-versatile"]);
    expect(patched.json.key.restricted).toBe(true);
  });

  it("validates name and allowedModels types", async () => {
    const { env } = createMockEnv();
    const badName = await call(env, "POST", "/virtual-keys", JSON.stringify({ name: 42 }));
    expect(badName.status).toBe(400);
    const badList = await call(env, "POST", "/virtual-keys", JSON.stringify({ allowedModels: "groq/*" }));
    expect(badList.status).toBe(400);
    const badItems = await call(env, "POST", "/virtual-keys", JSON.stringify({ allowedModels: [1, 2] }));
    expect(badItems.status).toBe(400);
  });
});

describe("P2 body and settings validation", () => {
  it("state-changing endpoints answer 400 JSON for a malformed body", async () => {
    const { env } = createMockEnv();
    const res = await call(env, "POST", "/virtual-keys", '{"name":');
    expect(res.status).toBe(400);
    expect(res.text).toContain("invalid_body");
    const notAnObject = await call(env, "POST", "/virtual-keys", '"x"');
    expect(notAnObject.status).toBe(400);
    const array = await call(env, "POST", "/virtual-keys", "[]");
    expect(array.status).toBe(400);
    // An empty body is invalid for an endpoint that requires fields.
    const empty = await call(env, "PATCH", "/virtual-keys/sk-x", "");
    expect(empty.status).toBe(400);
  });

  it("PUT /models/override rejects out-of-range kind/caps bitmasks", async () => {
    const { env } = createMockEnv();
    const base = { provider: "groq", model: "llama-3.3-70b-versatile" };
    const kind = await call(env, "PUT", "/models/override", JSON.stringify({ ...base, kind: 9999 }));
    expect(kind.status).toBe(400);
    const caps = await call(env, "PUT", "/models/override", JSON.stringify({ ...base, caps: -1 }));
    expect(caps.status).toBe(400);
    // Fractional values are floored (1.5 → CHAT); the mask must still be valid.
    const fractional = await call(env, "PUT", "/models/override", JSON.stringify({ ...base, kind: 1.5 }));
    expect(fractional.status).toBe(200);
    const fractionalMask = await call(env, "PUT", "/models/override", JSON.stringify({ ...base, kind: 3.9 }));
    expect(fractionalMask.status).toBe(200);
    const stringKind = await call(env, "PUT", "/models/override", JSON.stringify({ ...base, kind: "chat" }));
    expect(stringKind.status).toBe(400);
    const negativeCtx = await call(env, "PUT", "/models/override", JSON.stringify({ ...base, ctx: -1 }));
    expect(negativeCtx.status).toBe(400);
  });

  it("PATCH /settings validates the routing strategy and the relay URL", async () => {
    const { env } = createMockEnv();
    const badStrategy = await call(env, "PATCH", "/settings", JSON.stringify({ defaultRoutingStrategy: "nope" }));
    expect(badStrategy.status).toBe(400);
    const badRelay = await call(env, "PATCH", "/settings", JSON.stringify({ proxyRelayUrl: "not a url" }));
    expect(badRelay.status).toBe(400);
    const good = await call(
      env,
      "PATCH",
      "/settings",
      JSON.stringify({ defaultRoutingStrategy: "round-robin", proxyRelayUrl: "https://relay.example.com/?url={url}" }),
    );
    expect(good.status).toBe(200);
  });
});

describe("P2 GET /antigravity/status is a pure read", () => {
  it("does not write the account list back to KV", async () => {
    const { env, keys } = createMockEnv();
    await setStoredProviderCredentials(env, "antigravity", [
      {
        apiKey: JSON.stringify({
          refresh_token: "rt-one",
          project_id: "proj-1",
          email: "one@example.com",
          connected_at: "2026-01-01T00:00:00.000Z",
        }),
      },
    ]);
    invalidateCache();
    const before = JSON.stringify(keys.get("credentials_antigravity"));
    const res = await call(env, "GET", "/antigravity/status");
    expect(res.status).toBe(200);
    expect(res.json.accountCount).toBe(1);
    expect(JSON.stringify(keys.get("credentials_antigravity"))).toBe(before);
  });
});

describe("P1-C6 GET /quotas caching", () => {
  it("probes each connection once and serves the second call from cache", async () => {
    const { env } = createMockEnv();
    await setStoredProviderCredentials(env, "deepseek", [{ apiKey: "sk-deepseek-key" }]);
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          is_available: true,
          balance_infos: [{ currency: "USD", total_balance: "10.00" }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const first = await call(env, "GET", "/quotas");
    expect(first.status).toBe(200);
    const callsAfterFirst = fetchMock.mock.calls.length;
    const second = await call(env, "GET", "/quotas");
    expect(second.status).toBe(200);
    expect(fetchMock.mock.calls.length).toBe(callsAfterFirst);
  });
});
