import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import { invalidateCache } from "@/admin/store";
import type { EnvBindings } from "@/types/provider";

const MASTER = "master-rerank-batch";
const auth = { Authorization: `Bearer ${MASTER}`, "Content-Type": "application/json" };

beforeEach(() => invalidateCache());
afterEach(() => vi.unstubAllGlobals());

function mockEnv(run?: (model: string, input: unknown) => Promise<unknown>, cache = new Map<string, string>()) {
  const get = async (k: string | string[]) =>
    Array.isArray(k) ? new Map(k.map((x) => [x, cache.get(x) ?? null])) : (cache.get(k) ?? null);
  const kv = {
    get,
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
  };
  return {
    env: {
      AUTH_TOKEN: MASTER,
      ...(run ? { AI: { run } } : {}),
      OMNI_KEYS: kv,
      OMNI_CACHE: kv,
    } as unknown as EnvBindings,
    cache,
  };
}

describe("POST /v1/rerank fallback route", () => {
  it("dispatches a Workers AI rerank model directly and strips the model field", async () => {
    const run = vi.fn(async (_model: string, input: any) => ({
      response: [{ id: 0, score: 0.98 }],
      echoInputKeys: Object.keys(input),
    }));
    const { env } = mockEnv(run);
    const res = await app.request(
      "/v1/rerank",
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          model: "@cf/baai/bge-reranker-base",
          query: "edge routing",
          contexts: [{ text: "Cloudflare Workers AI gateway" }],
        }),
      },
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.response[0].score).toBe(0.98);
    expect(body.echoInputKeys).not.toContain("model");
    expect(run).toHaveBeenCalledWith(
      "@cf/baai/bge-reranker-base",
      expect.objectContaining({ query: "edge routing" }),
    );
  });

  it("rejects non-rerank models with structured 400 JSON (never SPA HTML)", async () => {
    const { env } = mockEnv(async () => ({}));
    const res = await app.request(
      "/v1/rerank",
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ model: "gpt-4o", query: "hi", contexts: [] }),
      },
      env,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    expect(body.error.classification).toBe("model_not_supported");
  });

  it("rejects missing model with 400 invalid_request", async () => {
    const { env } = mockEnv(async () => ({}));
    const res = await app.request(
      "/v1/rerank",
      { method: "POST", headers: auth, body: JSON.stringify({ query: "hi" }) },
      env,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    expect(body.error.classification).toBe("invalid_request");
  });
});

describe("POST /api/admin/providers/:id/test-models batching & 429 stop (QA3 Bug 26)", () => {
  it("caps a single invocation at 40 models and returns the remainder in done.skipped", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({ choices: [{ message: { content: "OK" } }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { env } = mockEnv();
    const models = Array.from({ length: 55 }, (_, i) => `model-${i + 1}`);
    const res = await app.request(
      "/api/admin/providers/pollinations/test-models",
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ models }),
      },
      env,
    );
    expect(res.status).toBe(200);
    const lines = (await res.text())
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const start = lines.find((l) => l.type === "start");
    const results = lines.filter((l) => l.type === "result");
    const done = lines.find((l) => l.type === "done");

    expect(start).toEqual({ type: "start", total: 40, skipped: 15 });
    expect(results).toHaveLength(40);
    expect(done.skipped).toHaveLength(15);
    expect(done.skipped[0]).toBe("model-41");
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(45);
  });

  it("stops batch early on 429 and returns remaining models with rateLimited + retryAfter", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ error: { message: "rate limited" } }), {
        status: 429,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { env } = mockEnv();
    const models = Array.from({ length: 20 }, (_, i) => `model-${i + 1}`);
    const res = await app.request(
      "/api/admin/providers/pollinations/test-models",
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ models }),
      },
      env,
    );
    expect(res.status).toBe(200);
    const lines = (await res.text())
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const results = lines.filter((l) => l.type === "result");
    const done = lines.find((l) => l.type === "done");

    // Concurrency is 6, so at most ~6 models start before rateLimited halts the rest.
    expect(results.length).toBeLessThan(20);
    expect(done.rateLimited).toBe(true);
    expect(done.retryAfter).toBeGreaterThan(0);
    expect(results.length + done.skipped.length).toBe(20);
  });
});
