import { afterEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import { invalidateCache, mutateAdminConfig } from "@/admin/store";
import { compileTargets } from "@/models/compile";
import { resetRouteCaches } from "@/models/routeCache";
import type { DictKv } from "@/models/dict";
import type { EnvBindings } from "@/types/provider";

/**
 * Live probe (Muse, 2026-12-08, commit 5624b7a) rejects on several points.
 * These tests reproduce the reported contradictions so the fix can be proved.
 */

afterEach(() => {
  vi.unstubAllGlobals();
  // The 60 s list cache and the route cache are module-level; suites below seed
  // different stores.
  resetRouteCaches();
});

const MASTER = "master-secret-1234";
const master = { Authorization: `Bearer ${MASTER}`, "Content-Type": "application/json" };
const KEY = "sk-live-probe";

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
      list: async ({ prefix }: { prefix: string }) => ({
        keys: [...cache.keys()].filter((n) => n.startsWith(prefix)).map((name) => ({ name })),
        list_complete: true,
        cursor: undefined,
      }),
    } as unknown as KVNamespace,
  } as unknown as EnvBindings;
  return { env, data, cache };
}

async function seedRestricted(env: EnvBindings) {
  await mutateAdminConfig(env, (cfg) => {
    cfg.virtualKeys[KEY] = {
      id: KEY,
      name: "probe",
      createdAt: new Date().toISOString(),
      restricted: true,
      allowedModels: ["groq/llama-3.3-70b-versatile"],
      totalRequests: 0,
      enabled: true,
    };
  });
  invalidateCache();
}

const vkey = { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" };

describe("live probe reproduction — search/fetch gate", () => {
  it("a restricted key is refused on /v1/search and /v1/web/fetch", async () => {
    const { env } = createMockEnv();
    await seedRestricted(env);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ results: [] }), { status: 200, headers: { "Content-Type": "application/json" } })));
    const search = await app.request("/v1/search", { method: "POST", headers: vkey, body: JSON.stringify({ query: "x" }) }, env);
    const fetchRes = await app.request("/v1/web/fetch", { method: "POST", headers: vkey, body: JSON.stringify({ url: "https://example.com" }) }, env);
    expect(search.status, "search").toBe(403);
    expect(fetchRes.status, "web/fetch").toBe(403);
  });
});

describe("live probe reproduction — decisions envelope", () => {
  it("answers {object:'decision', decision: …} for clef-omni", async () => {
    const { env } = createMockEnv();
    const AI = { run: async () => ({ answers: { q: { noul: 0.9 } }, usage: { input_tokens: 3 } }) };
    (env as any).AI = AI;
    const res = await app.request(
      "/v1/decisions",
      { method: "POST", headers: master, body: JSON.stringify({ model: "@cf/cloudflare/clef-omni", state: "s", questions: { q: { type: "noul", instructions: "x" } } }) },
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.object).toBe("decision");
    expect(body).toHaveProperty("decision");
    expect(body.decision.answers).toEqual({ q: { noul: 0.9 } });
    // Monitoring scripts also read the answers at the top level.
    expect(body.answers).toEqual(body.decision.answers);
    expect(typeof body.latency_ms).toBe("number");
  });
});

describe("live probe reproduction — ?kind= lists", () => {
  it("embedding/image/rerank lists are not empty when the catalog has them", async () => {
    const { env, data } = createMockEnv();
    const kv = { get: env.OMNI_KEYS!.get as any, put: async (k: string, v: string) => void data.set(k, v) } as DictKv;
    await compileTargets(kv, [
      { providerId: "cf", modelId: "@cf/baai/bge-large-en-v1.5" },
      { providerId: "cf", modelId: "@cf/baai/bge-reranker-base" },
      { providerId: "cf", modelId: "@cf/black-forest-labs/flux-1-schnell" },
      { providerId: "groq", modelId: "llama-3.3-70b-versatile" },
    ]);
    data.set("model:synced", "1");
    invalidateCache();
    for (const kind of ["chat", "embedding", "rerank", "image"]) {
      const res = await app.request(`/v1/models?kind=${kind}`, { headers: master }, env);
      const body = (await res.json()) as { data: unknown[] };
      expect(body.data.length, kind).toBeGreaterThan(0);
    }
  });

  it("singular and plural kind names answer the same compiled list", async () => {
    const { env, data } = createMockEnv();
    const kv = { get: env.OMNI_KEYS!.get as any, put: async (k: string, v: string) => void data.set(k, v) } as DictKv;
    await compileTargets(kv, [
      { providerId: "cf", modelId: "@cf/baai/bge-large-en-v1.5" },
      { providerId: "cf", modelId: "@cf/black-forest-labs/flux-1-schnell" },
    ]);
    data.set("model:synced", "1");
    invalidateCache();
    for (const [singular, plural] of [
      ["embedding", "embeddings"],
      ["image", "images"],
    ]) {
      const one = (await (await app.request(`/v1/models?kind=${singular}`, { headers: master }, env)).json()) as {
        data: string[];
      };
      const many = (await (await app.request(`/v1/models?kind=${plural}`, { headers: master }, env)).json()) as {
        data: string[];
      };
      expect(one.data.length, singular).toBeGreaterThan(0);
      expect(many.data, plural).toEqual(one.data);
    }
  });

  it("a stored list written as a list body still parses", async () => {
    const { env, data } = createMockEnv();
    const frag = JSON.stringify({ id: "flux-x", object: "model", kind: 4 });
    data.set("model:synced", "1");
    data.set("model:list:image", JSON.stringify({ object: "list", data: [frag] }));
    invalidateCache();
    const res = await app.request("/v1/models?kind=images", { headers: master }, env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Array<{ id: string }> };
    expect(body.data.map((entry) => entry.id)).toEqual(["flux-x"]);
  });
});

describe("live probe reproduction — routed pass-through", () => {
  it("/v1/decisions skips the generic routed pass-through", async () => {
    const { env } = createMockEnv();
    // The generic `app.use("/v1/*")` middleware answers non-chat endpoints
    // before the route handler that owns them. For `/v1/decisions` that leaked
    // the raw upstream body (live: `{answers, usage}`, no `object`/`decision`),
    // so the middleware must not claim the path.
    const seen: string[] = [];
    vi.stubGlobal("fetch", async () => {
      seen.push("upstream");
      throw new Error("the decision handler must answer without a raw pass-through");
    });
    (env as any).AI = {
      run: async () => {
        seen.push("ai");
        return { answers: { q: { noul: 0.9 } }, usage: { input_tokens: 3 } };
      },
    };
    const res = await app.request(
      "/v1/decisions",
      {
        method: "POST",
        headers: master,
        body: JSON.stringify({ model: "@cf/cloudflare/clef-omni", state: "s", questions: { q: { type: "noul", instructions: "x" } } }),
      },
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.object).toBe("decision");
    expect(body).toHaveProperty("decision");
    expect(body.answers).toEqual({ q: { noul: 0.9 } });
    expect(seen).toEqual(["ai"]);
  });
});

describe("live probe reproduction — model entries carry kinds", () => {
  it("a multi-kind (chat|decision override) entry reports both endpoints", async () => {
    const { env, data } = createMockEnv();
    const kv = { get: env.OMNI_KEYS!.get as any, put: async (k: string, v: string) => void data.set(k, v) } as DictKv;
    // chat|decision: one model answering two endpoints (an explicit override —
    // a plain decision model is decision-only, see qa-multi-kind-contract).
    data.set("model:list:all", JSON.stringify([
      JSON.stringify({ id: "clef-omni", object: "model", kind: 33, caps: 0 }),
      JSON.stringify({ id: "flux-1-schnell", object: "model", kind: 4, caps: 0 }),
    ]));
    data.set("model:synced", "1");
    invalidateCache();
    const res = await app.request("/v1/models?kind=chat", { headers: master }, env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Array<{ id: string; kinds?: string[] }> };
    const model = body.data.find((entry) => entry.id === "clef-omni");
    // The stored fragments are JSON strings, so the escaped form must be
    // handled — this is what a plain `includes('"kind":')` got wrong.
    expect(model?.kinds).toEqual(expect.arrayContaining(["chat", "decisions"]));
    void kv;
  });

  it("a decision-only clef-omni is listed as decisions, never chat", async () => {
    const { env, data } = createMockEnv();
    data.set("model:list:all", JSON.stringify([
      JSON.stringify({ id: "llama-3.3-70b-versatile", object: "model", kind: 1, caps: 0 }),
    ]));
    data.set("model:list:decision", JSON.stringify([
      JSON.stringify({ id: "clef-omni", object: "model", kind: 32, caps: 0 }),
    ]));
    data.set("model:synced", "1");
    invalidateCache();
    const chat = (await (await app.request("/v1/models?kind=chat", { headers: master }, env)).json()) as {
      data: Array<{ id: string; kinds?: string[] }>;
    };
    expect(chat.data.map((entry) => entry.id)).not.toContain("clef-omni");
    const decision = (await (await app.request("/v1/models?kind=decision", { headers: master }, env)).json()) as {
      data: Array<{ id: string; kinds?: string[] }>;
    };
    const entry = decision.data.find((e) => e.id === "clef-omni");
    expect(entry?.kinds).toEqual(["decisions"]);
  });
});
