import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import { invalidateCache, mutateAdminConfig, setStoredProviderCredentials } from "@/admin/store";
import { resetRouteCaches } from "@/models/routeCache";
import type { EnvBindings } from "@/types/provider";

/**
 * DECISIONS-UNIFY regressions.
 *
 * - one endpoint (`POST /v1/decisions`), `/v1/decide` removed entirely;
 * - the read path never consumes a body it does not use (legacy handlers must
 *   still see it), and Workers AI never receives routing-only fields (`model`);
 * - route lookup is independent of the model string form.
 */

const MASTER = "master-secret-1234";
const KEY = "sk-unify-restricted";

function createMockEnv(extra: Record<string, unknown> = {}) {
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
    OMNI_CACHE: { get: async () => null, put: async () => {}, delete: async () => {} } as unknown as KVNamespace,
    ...extra,
  } as unknown as EnvBindings;
  return { env, data };
}

const master = { Authorization: `Bearer ${MASTER}`, "Content-Type": "application/json" };

const NOUL_BODY = {
  model: "@cf/cloudflare/clef-omni",
  state: "Khách báo đèn LOS đỏ.",
  questions: { is_animal: { type: "noul", instructions: "Có phải sự cố động vật?" } },
};

function stubAI() {
  const runs: Array<{ model: string; input: any }> = [];
  const AI = {
    run: vi.fn(async (model: string, input: any) => {
      runs.push({ model, input });
      return { model: "clef-omni", answers: { is_animal: { noul: 0.9861 } }, usage: { input_tokens: 12 } };
    }),
  };
  return { AI, runs };
}

beforeEach(() => {
  invalidateCache();
  resetRouteCaches();
});
afterEach(() => vi.unstubAllGlobals());

describe("/v1/decisions is the single decision endpoint", () => {
  it("answers clef-omni with the decision envelope (any model string form)", async () => {
    const { env } = createMockEnv();
    const { AI } = stubAI();
    (env as any).AI = AI;
    for (const model of ["@cf/cloudflare/clef-omni", "clef-omni", "cloudflare/clef-omni", "cloudflare-ai/@cf/cloudflare/clef-omni"]) {
      const res = await app.request(
        "/v1/decisions",
        { method: "POST", headers: master, body: JSON.stringify({ ...NOUL_BODY, model }) },
        env,
      );
      expect(res.status, model).toBe(200);
      const body = (await res.json()) as any;
      expect(body.object).toBe("decision");
      expect(body.model).toBe(model);
      expect(body.decision.answers.is_animal.noul).toBeCloseTo(0.9861);
    }
  });

  it("removed the old /v1/decide route (no alias)", async () => {
    const { env } = createMockEnv();
    const { AI } = stubAI();
    (env as any).AI = AI;
    const res = await app.request("/v1/decide", { method: "POST", headers: master, body: JSON.stringify(NOUL_BODY) }, env);
    expect(res.status).toBe(404);
    expect(AI.run).not.toHaveBeenCalled();
  });

  it("400 when model is missing (never 404)", async () => {
    const { env } = createMockEnv();
    (env as any).AI = stubAI().AI;
    const res = await app.request(
      "/v1/decisions",
      { method: "POST", headers: master, body: JSON.stringify({ state: "s", questions: NOUL_BODY.questions }) },
      env,
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.code).toBe("model_required");
  });

  it("400 (not 404/502) for a malformed clef-omni schema", async () => {
    const { env } = createMockEnv();
    const { AI } = stubAI();
    (env as any).AI = AI;
    const cases = [
      { ...NOUL_BODY, questions: [{ type: "noul", instructions: "x" }] },
      { ...NOUL_BODY, questions: { q: { type: "boolean", instructions: "x" } } },
      { ...NOUL_BODY, questions: { q: { type: "noul" } } },
    ];
    for (const body of cases) {
      const res = await app.request("/v1/decisions", { method: "POST", headers: master, body: JSON.stringify(body) }, env);
      expect(res.status).toBe(400);
    }
    expect(AI.run).not.toHaveBeenCalled();
  });

  it("restricted key: 403 on both paths, master: 200 / 404", async () => {
    const { env } = createMockEnv();
    const { AI } = stubAI();
    (env as any).AI = AI;
    await mutateAdminConfig(env, (cfg) => {
      cfg.virtualKeys[KEY] = {
        id: KEY,
        name: "r",
        createdAt: new Date().toISOString(),
        restricted: true,
        allowedModels: ["groq/llama-3.3-70b-versatile"],
        totalRequests: 0,
        enabled: true,
      };
    });
    invalidateCache();
    const key = { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" };
    const restricted = await app.request("/v1/decisions", { method: "POST", headers: key, body: JSON.stringify(NOUL_BODY) }, env);
    expect(restricted.status).toBe(403);
    const gone = await app.request("/v1/decide", { method: "POST", headers: key, body: JSON.stringify(NOUL_BODY) }, env);
    expect(gone.status).toBe(404);
    expect(AI.run).not.toHaveBeenCalled();
    const ok = await app.request("/v1/decisions", { method: "POST", headers: master, body: JSON.stringify(NOUL_BODY) }, env);
    expect(ok.status).toBe(200);
  });
});

describe("read path does not break legacy handlers or Workers AI", () => {
  it("a request without `model` still reaches its handler with the body intact", async () => {
    const { env } = createMockEnv();
    const { AI } = stubAI();
    (env as any).AI = AI;
    const res = await app.request(
      "/v1/images/generations",
      { method: "POST", headers: master, body: JSON.stringify({ prompt: "a cat" }) },
      env,
    );
    // Previously the peek consumed the body: 400 "'prompt' is required".
    expect(res.status).not.toBe(400);
  });

  it("Workers AI never receives the routing-only `model` field", async () => {
    const { env } = createMockEnv();
    const run = vi.fn(async (_m: string, _input: unknown) => ({ claims: [] }));
    (env as any).AI = { run };
    await app.request(
      "/v1/images/generations",
      { method: "POST", headers: master, body: JSON.stringify({ model: "flux-1-schnell", prompt: "a cat" }) },
      env,
    );
    for (const call of run.mock.calls) {
      expect(call[1]).not.toHaveProperty("model");
    }
  });

  it("route lookup ignores the string form of the model", async () => {
    const { env, data } = createMockEnv();
    data.set("model:meta", JSON.stringify({ "bge-large-en-v1.5": [2, 0, 0, 4, 1] }));
    data.set(
      "model:route:bge-large-en-v1.5",
      JSON.stringify({ k: 2, c: 0, x: 0, g: "bge-large-en-v1.5", t: [["acme", "bge-large-en-v1.5"]] }),
    );
    await mutateAdminConfig(env, (cfg) => {
      cfg.providerStates = { ...(cfg.providerStates || {}), acme: { enabled: true } };
      cfg.customProviders = {
        ...(cfg.customProviders || {}),
        acme: { id: "acme", name: "Acme", baseUrl: "https://acme.test/v1", protocol: "openai", models: [] } as never,
      };
    });
    await setStoredProviderCredentials(env, "acme", [{ apiKey: "k" }]);
    invalidateCache();
    resetRouteCaches();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ data: [{ embedding: [1] }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })));
    for (const model of ["bge-large-en-v1.5", "acme/bge-large-en-v1.5", "BGE-large-EN-v1.5"]) {
      resetRouteCaches();
      const res = await app.request(
        "/v1/embeddings",
        { method: "POST", headers: master, body: JSON.stringify({ model, input: "hello" }) },
        env,
      );
      expect(res.status, model).toBe(200);
    }
  });
});
