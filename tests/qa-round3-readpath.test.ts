import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import { invalidateCache, mutateAdminConfig, setStoredProviderCredentials } from "@/admin/store";
import { resetRouteCaches } from "@/models/routeCache";
import type { EnvBindings } from "@/types/provider";

/**
 * QA-ROUND3 P2-R2 — the non-chat read path ignored the circuit breaker and key
 * rotation, and had no overall deadline.
 */

const MASTER = "master-secret-1234";
const master = { Authorization: `Bearer ${MASTER}`, "Content-Type": "application/json" };

function createMockEnv() {
  const data = new Map<string, string>();
  const cache = new Map<string, string>();
  const get = (store: Map<string, string>) => async (k: string | string[]) =>
    Array.isArray(k) ? new Map(k.map((x) => [x, store.get(x) ?? null])) : (store.get(k) ?? null);
  const env = {
    AUTH_TOKEN: MASTER,
    OMNI_KEYS: {
      get: get(data),
      put: async (k: string, v: string) => {
        data.set(k, v);
      },
      delete: async (k: string) => {
        data.delete(k);
      },
    } as unknown as KVNamespace,
    OMNI_CACHE: {
      get: get(cache),
      put: async (k: string, v: string) => {
        cache.set(k, v);
      },
      delete: async (k: string) => {
        cache.delete(k);
      },
    } as unknown as KVNamespace,
  } as unknown as EnvBindings;
  return { env, data, cache };
}

async function seed(env: EnvBindings, data: Map<string, string>, targets: Array<[string, string]>) {
  // A decision-kind route is dispatched by the READ PATH (chat routes go
  // through the cascade, which has its own circuit/cooldown logic).
  data.set("model:meta", JSON.stringify({ "rr-model": [32, 0, 0, 4, 1] }));
  data.set("model:route:rr-model", JSON.stringify({ k: 32, c: 0, x: 0, g: "rr-model", t: targets }));
  await mutateAdminConfig(env, (cfg) => {
    cfg.providerStates = { ...(cfg.providerStates || {}), alpha: { enabled: true }, beta: { enabled: true } };
    cfg.customProviders = {
      ...(cfg.customProviders || {}),
      alpha: { id: "alpha", name: "A", baseUrl: "https://alpha.test/v1", protocol: "openai", models: [] } as never,
      beta: { id: "beta", name: "B", baseUrl: "https://beta.test/v1", protocol: "openai", models: [] } as never,
    };
  });
  await setStoredProviderCredentials(env, "alpha", [{ apiKey: "a1" }, { apiKey: "a2" }]);
  await setStoredProviderCredentials(env, "beta", [{ apiKey: "b1" }]);
  invalidateCache();
  resetRouteCaches();
}

const rerank = (env: EnvBindings) =>
  app.request(
    "/v1/decisions",
    {
      method: "POST",
      headers: master,
      // A non-clef model goes through the generic compiled-route branch.
      body: JSON.stringify({ model: "rr-model", state: "s", questions: { q: { type: "noul", instructions: "x" } } }),
    },
    env,
  );

beforeEach(() => {
  invalidateCache();
  resetRouteCaches();
});
afterEach(() => vi.unstubAllGlobals());

describe("read path honours the circuit breaker and key rotation (P2-R2)", () => {
  it("skips a provider whose circuit is tripped", async () => {
    const { env, data, cache } = createMockEnv();
    await seed(env, data, [["alpha", "rr"], ["beta", "rr"]]);
    cache.set(
      "circuit:alpha",
      JSON.stringify({ failures: 9, trippedAt: Date.now(), lastFailure: Date.now(), lastSuccess: 0 }),
    );
    const hits: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (u: any) => {
        hits.push(String(u));
        return new Response(JSON.stringify({ results: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
      }),
    );
    const res = await rerank(env);
    expect(res.status).toBe(200);
    // R2: a tripped provider is not contacted at all (previously it was tried
    // and only failed over on its error).
    expect(hits.some((u) => u.includes("alpha.test"))).toBe(false);
    expect(hits.some((u) => u.includes("beta.test"))).toBe(true);
  });

  it("picks a cooled-down key's peer on the first attempt instead of burning it", async () => {
    const { env, data } = createMockEnv();
    await seed(env, data, [["alpha", "rr"]]);
    const keyPool = await import("@/routing/keyPool");
    // Cooldown the priority-1 key for this model: the first attempt must use
    // the other key, not try the cooled one and fail over.
    await keyPool.markKeyModelUnavailable(env, "a1", "rr", 600);
    const auths: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_u: any, init: any) => {
        auths.push(new Headers(init?.headers).get("Authorization") || "");
        return new Response(JSON.stringify({ results: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
      }),
    );
    const res = await rerank(env);
    expect(res.status).toBe(200);
    // R2: `selectCredentialForAttempt` (cooldown aware) instead of credential[0].
    expect(auths).toEqual([expect.stringContaining("a2")]);
  });
});
