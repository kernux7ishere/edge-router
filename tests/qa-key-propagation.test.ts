import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import { getAdminConfig, invalidateCache, mutateAdminConfig } from "@/admin/store";
import type { EnvBindings } from "@/types/provider";

/**
 * Live probe (commit a0170d3): a key created a moment ago answered 401 on
 * /v1/decisions and chat while the stored config already contained it — the
 * isolate's cached config predated the write (another POP stored it). A fresh
 * key must work immediately; an invalid one must still be a 401.
 */

const MASTER = "master-propagation-1234";
const master = { Authorization: `Bearer ${MASTER}`, "Content-Type": "application/json" };

beforeEach(() => {
  invalidateCache();
});
afterEach(() => vi.unstubAllGlobals());

function mockEnv() {
  const data = new Map<string, string>();
  const get = async (k: string | string[]) =>
    Array.isArray(k) ? new Map(k.map((x) => [x, data.get(x) ?? null])) : (data.get(k) ?? null);
  const env = {
    AUTH_TOKEN: MASTER,
    OMNI_KEYS: {
      get,
      put: async (k: string, v: string) => {
        data.set(k, v);
      },
      delete: async (k: string) => {
        data.delete(k);
      },
    } as unknown as KVNamespace,
    OMNI_CACHE: {
      get,
      put: async (k: string, v: string) => {
        data.set(`cache:${k}`, v);
      },
      delete: async () => {},
      list: async () => ({ keys: [], list_complete: true, cursor: undefined }),
    } as unknown as KVNamespace,
  } as unknown as EnvBindings;
  return { env, data };
}

/** Stores a key the way another POP's admin write would (KV only). */
async function storeKeyFromAnotherPop(env: EnvBindings, key: string, config: Record<string, unknown>) {
  const kv = env.OMNI_KEYS as unknown as KVNamespace;
  const raw = JSON.parse((await kv.get("admin:config")) || "{}") as Record<string, unknown>;
  const seq = Number(raw._seq ?? 0) + 1;
  await kv.put(
    "admin:config",
    JSON.stringify({
      ...raw,
      ...config,
      _seq: seq,
      virtualKeys: {
        ...((raw.virtualKeys as Record<string, unknown>) || {}),
        [key]: {
          id: key,
          name: "fresh",
          createdAt: new Date().toISOString(),
          restricted: true,
          allowedModels: ["clef-provider/clef-omni"],
          totalRequests: 0,
          enabled: true,
        },
      },
    }),
  );
}

const DECISION_BODY = JSON.stringify({
  model: "clef-provider/clef-omni",
  state: "s",
  questions: [{ name: "q", instructions: "pick" }],
});

async function seedDecisionRoute(env: EnvBindings) {
  const { compileTargets } = await import("@/models/compile");
  await mutateAdminConfig(env, (cfg) => {
    cfg.providerStates["clef-provider"] = { enabled: true };
  });
  const data = (env.OMNI_KEYS as unknown as { get(k: string): Promise<string | null> }).get;
  const kv = {
    get: data as never,
    put: async (k: string, v: string) => {
      const store = env.OMNI_KEYS as unknown as { put(k: string, v: string): Promise<void> };
      await store.put(k, v);
    },
  };
  await compileTargets(kv as never, [{ providerId: "clef-provider", modelId: "clef-omni" }]);
  await env.OMNI_KEYS!.put("model:synced", "1");
  await env.OMNI_KEYS!.put(
    "credentials_clef-provider",
    JSON.stringify([{ id: "c1", apiKey: "sk-upstream", enabled: true }]),
  );
  invalidateCache();
}

describe("fresh virtual key propagation", () => {
  it("a key stored after this isolate cached the config is accepted on /v1/decisions", async () => {
    const { env } = mockEnv();
    await seedDecisionRoute(env);
    // Prime the isolate cache with a copy that does not contain the key.
    const cached = await getAdminConfig(env);
    expect(cached.virtualKeys?.["sk-fresh"]).toBeUndefined();

    await storeKeyFromAnotherPop(env, "sk-fresh", {});

    vi.stubGlobal(
      "fetch",
      async () => new Response(JSON.stringify({ id: "d", choices: [] }), { headers: { "Content-Type": "application/json" } }),
    );
    const res = await app.request(
      "/v1/decisions",
      { method: "POST", headers: { Authorization: "Bearer sk-fresh", "Content-Type": "application/json" }, body: DECISION_BODY },
      env,
    );
    const text = await res.clone().text();
    // Authentication and the per-key gate happen before route dispatch: a 401
    // here is the regression; anything else means the key was resolved (the
    // stub upstream is not reachable from the mock KV, so 502 is expected).
    expect(res.status, text.slice(0, 300)).not.toBe(401);
    expect(text).not.toContain("Unauthorized");
  });

  it("an unknown key is still a 401 (no bypass)", async () => {
    const { env } = mockEnv();
    await seedDecisionRoute(env);
    await getAdminConfig(env);
    const res = await app.request(
      "/v1/decisions",
      { method: "POST", headers: { Authorization: "Bearer sk-never-issued", "Content-Type": "application/json" }, body: DECISION_BODY },
      env,
    );
    expect(res.status).toBe(401);
  });
});

describe("auth is identical on every /v1 route (decisions 401 anomaly)", () => {
  it("a fresh key resolves on /v1/decisions exactly like on /v1/chat and search", async () => {
    const { env, data } = mockEnv();
    // Prime the isolate cache with a copy that does not contain the key.
    await getAdminConfig(env);
    await storeKeyFromAnotherPop(env, "sk-same-everywhere", {});
    const send = (path: string) =>
      app.request(
        path,
        {
          method: "POST",
          headers: { Authorization: "Bearer sk-same-everywhere", "Content-Type": "application/json" },
          body: JSON.stringify({ model: "clef-provider/clef-omni", state: "s", questions: [{ name: "q", instructions: "p" }] }),
        },
        env,
      );
    // Every route must agree: never 401 because the cache predates the write.
    for (const path of ["/v1/decisions", "/v1/search"]) {
      const res = await send(path);
      expect(res.status, `${path} must not 401 for a valid fresh key: ${await res.clone().text()}`).not.toBe(401);
    }
    void data;
  });
});

describe("a brand-new key resolves even when the config document is stale", () => {
  it("uses the per-key record when the cached/config copy lacks the key", async () => {
    const { env, data } = mockEnv();
    const created = (await (await app.request(
      "/api/admin/virtual-keys",
      { method: "POST", headers: master, body: JSON.stringify({ name: "fresh", restricted: false, allowedModels: ["*"] }) },
      env,
    )).json()) as any;
    const key = created.key.id as string;
    // Simulate every colo still serving the pre-create config.
    const raw = JSON.parse(data.get("admin:config")!);
    delete raw.virtualKeys[key];
    data.set("admin:config", JSON.stringify(raw));
    invalidateCache();
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ choices: [] }), { headers: { "Content-Type": "application/json" } }));
    const res = await app.request(
      "/v1/chat/completions",
      { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify({ model: "groq/x", messages: [] }) },
      env,
    );
    // Auth resolved (not 401) even with no trace of the key in the config.
    expect(res.status).not.toBe(401);
  });

  it("a revoked key does not resolve through the fast record", async () => {
    const { env } = mockEnv();
    const created = (await (await app.request(
      "/api/admin/virtual-keys",
      { method: "POST", headers: master, body: JSON.stringify({ name: "gone", restricted: false, allowedModels: ["*"] }) },
      env,
    )).json()) as any;
    const key = created.key.id as string;
    await app.request(`/api/admin/virtual-keys/${key}`, { method: "DELETE", headers: master }, env);
    const res = await app.request(
      "/v1/chat/completions",
      { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify({ model: "groq/x", messages: [] }) },
      env,
    );
    expect(res.status).toBe(401);
  });
});
