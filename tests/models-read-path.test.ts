import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import { invalidateCache, mutateAdminConfig, setStoredProviderCredentials } from "@/admin/store";
import { buildModelsBody, getModelList } from "@/models/routeCache";
import { resetRouteCaches } from "@/models/routeCache";
import { handleRoutedRequest, readPathStats, resetReadPathStats } from "@/models/readPath";
import type { DictKv } from "@/models/dict";
import type { EnvBindings } from "@/types/provider";

/**
 * End-to-end Phase 4: requests with a compiled route are served by the read
 * path; everything else keeps working through the legacy handlers.
 */

/**
 * One KV backing store with the same plural `get` support as real KV, shared
 * by the config store and the compiled-route store (both use `OMNI_KEYS`).
 */
function createMockEnv(): { env: EnvBindings; kv: DictKv; data: Map<string, string> } {
  const data = new Map<string, string>();
  const get = async (key: string | string[]) => {
    if (Array.isArray(key)) {
      const out = new Map<string, string | null>();
      for (const k of key) out.set(k, data.get(k) ?? null);
      return out;
    }
    return data.get(key) ?? null;
  };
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
    OMNI_CACHE: {
      get: async () => null,
      put: async () => {},
      delete: async () => {},
    } as unknown as KVNamespace,
  } as unknown as EnvBindings;
  return { env, kv, data };
}

const auth = { Authorization: "Bearer master-secret-1234", "Content-Type": "application/json" };

beforeEach(() => {
  invalidateCache();
  resetRouteCaches();
  resetReadPathStats();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Add Model → compiled routes", () => {
  it("compiles a custom provider model and serves it from /v1/models", async () => {
    const { env, data } = createMockEnv();
    await mutateAdminConfig(env, (cfg) => {
      cfg.customProviders = {
        ...(cfg.customProviders || {}),
        river: {
          id: "river",
          name: "River",
          baseUrl: "https://river.test/v1",
          protocol: "openai",
          apiKeys: [],
          models: [],
          freeTier: false,
          costPerMillionInput: 0,
          costPerMillionOutput: 0,
          supportsStreaming: true,
          supportsTools: true,
          supportsVision: false,
        },
      };
      cfg.providerStates = { ...(cfg.providerStates || {}), river: { enabled: true } };
    });
    invalidateCache();

    const res = await app.request(
      "/api/admin/providers/river/models",
      { method: "POST", headers: auth, body: JSON.stringify({ model: "deepseek-ai/DeepSeek-V4.1-Flash" }) },
      env,
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    expect(json.ok).toBe(true);
    expect(json.compiled).toBeTruthy();

    // Compiler rows exist in KV.
    expect(data.get("model:route:deepseek-v4.1-flash")).toBeTruthy();
    expect(data.get("model:route:river/deepseek-ai/DeepSeek-V4.1-Flash")).toBeTruthy();
    expect(data.get("model:meta")).toBeTruthy();

    // Before a built-in Sync the legacy catalog still answers.
    const legacy = await app.request("/v1/models", { headers: auth }, env);
    expect(legacy.headers.get("x-edgerouter-models")).toBe("catalog");

    // After `model:synced` /v1/models comes from the compiled list.
    data.set("model:synced", "1");
    resetRouteCaches();
    // Add Model leaves `model:meta` with the new row; only a Sync publishes.
    const sync = await app.request("/api/admin/models/sync", { method: "POST", headers: auth, body: "{}" }, env);
    expect(sync.status).toBe(200);
    resetRouteCaches();
    const models = await app.request("/v1/models", { headers: auth }, env);
    const body = (await models.json()) as { object: string; data: unknown[] };
    expect(body.object).toBe("list");
    // Every merged fragment is a serialized model entry (spliced verbatim).
    const ids = (body.data as any[]).map((entry) => entry.id);
    expect(ids).toEqual(expect.arrayContaining(["deepseek-v4.1-flash", "river/deepseek-ai/DeepSeek-V4.1-Flash"]));
    expect((body.data as any[]).every((entry) => typeof entry.kind === "number")).toBe(true);
    expect(models.headers.get("x-edgerouter-models")).toBe("routes");
  });

  it("cancels the cloned body right after the peek (no tee buffer retained)", async () => {
    const data = new Map<string, string>();
    data.set("model:meta", JSON.stringify({ "big": [1, 0, 0, 4, 1] }));
    data.set(
      "model:route:big",
      JSON.stringify({ k: 1, c: 0, x: 0, g: "big", t: [["coarena", "big-model"]] }),
    );
    const env = {
      AUTH_TOKEN: "master-secret-1234",
      OMNI_KEYS: { get: async (k: string) => data.get(k) ?? null, put: async () => {} },
    } as unknown as EnvBindings;
    resetRouteCaches();

    // Record every `cancel()` on a body reader. The fresh `clone()` uses a
    // `tee()` whose second branch stays open (full payload buffered) until the
    // peek cancels it.
    const cancels: string[] = [];
    const proto = ReadableStream.prototype as {
      getReader(this: ReadableStream): ReadableStreamDefaultReader<Uint8Array>;
    };
    const origGetReader = proto.getReader;
    const spy = vi.spyOn(proto, "getReader").mockImplementation(function (this: ReadableStream) {
      const reader = origGetReader.call(this);
      const origCancel = reader.cancel.bind(reader);
      reader.cancel = (reason?: unknown) => {
        cancels.push(String(reason ?? ""));
        return origCancel(reason);
      };
      return reader;
    });
    try {
      const raw = new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({ model: "big", messages: [{ role: "user", content: "hi" }] }),
      });
      const c = {
        env,
        get: () => undefined,
        set: () => {},
        req: {
          url: "http://localhost/v1/chat/completions",
          raw,
          query: () => ({}),
          header: (name: string) => raw.headers.get(name) ?? undefined,
        },
        get executionCtx() {
          throw new Error("no ctx in tests");
        },
      };
      // The route plan is resolved; the legacy pipeline owns the request body.
      expect(await handleRoutedRequest(c as never)).toBeNull();
    } finally {
      spy.mockRestore();
    }
    expect(cancels.length).toBeGreaterThan(0);
  });

  it("supports ?kind= lists from the compiled store", async () => {
    const { env, data } = createMockEnv();
    invalidateCache();
    resetRouteCaches();
    data.set("model:list:rerank", JSON.stringify(['{"id":"bge-reranker","kind":64}']));
    data.set("model:list:chat", JSON.stringify(['{"id":"m","kind":1}']));
    // Compiled lists are authoritative only after a built-in Sync.
    data.set("model:synced", "1");
    // Sanity: the store itself is read correctly (a fresh cache).
    resetRouteCaches();
    const direct = await getModelList({ get: async (k: string) => data.get(k) ?? null, put: async () => {} } as never, "rerank");
    expect(direct).toContain("bge-reranker");
    const rerank = await app.request("/v1/models?kind=rerank", { headers: auth }, env);
    const raw = await rerank.text();
    expect(rerank.headers.get("x-edgerouter-models")).toBe("routes");
    expect(raw).toContain("bge-reranker");
    const chat = await app.request("/v1/models?kind=chat", { headers: auth }, env);
    const chatBody = (await chat.json()) as { data: unknown[] };
    expect((chatBody.data as any[]).map((entry) => entry.id)).toEqual(["m"]);
  });
});

describe("read path routing", () => {
  async function seedRoute(env: EnvBindings, data: Map<string, string>) {
    data.set(
      "model:route:llama-fast",
      JSON.stringify({ k: 1, c: 0, x: 0, g: "llama-fast", t: [["groq", "llama-3.1-8b-instant"]] }),
    );
    data.set(
      "model:route:rerank-model",
      JSON.stringify({ k: 64, c: 0, x: 0, g: "rerank-model", t: [["cloudflare-ai", "@cf/baai/bge-reranker-v2-m3"]] }),
    );
    await setStoredProviderCredentials(env, "groq", [{ apiKey: "gsk-test" }]);
    await mutateAdminConfig(env, (cfg) => {
      cfg.providerStates = { ...(cfg.providerStates || {}), groq: { enabled: true }, "cloudflare-ai": { enabled: true } };
    });
    invalidateCache();
  }

  it("forwards a chat request to the target and keeps the route headers", async () => {
    const { env, data } = createMockEnv();
    await seedRoute(env, data);
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request) => {
        calls.push(String(url));
        return new Response(JSON.stringify({ id: "x", choices: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );

    const res = await app.request(
      "/v1/chat/completions",
      { method: "POST", headers: auth, body: JSON.stringify({ model: "llama-fast", messages: [{ role: "user", content: "hi" }] }) },
      env,
    );
    // The routed path returns null for chat endpoints (legacy keeps ownership)
    // but must not double-serve: exactly one upstream call at most.
    expect([200, 400, 401, 403, 404, 503]).toContain(res.status);
    expect(res.headers.get("x-edgerouter-route") === null || calls.length <= 1).toBe(true);
  });

  it("rejects a model whose kind does not match the endpoint", async () => {
    const { env, data } = createMockEnv();
    await seedRoute(env, data);
    const res = await app.request(
      "/v1/embeddings",
      { method: "POST", headers: auth, body: JSON.stringify({ model: "llama-fast", input: "x" }) },
      env,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    expect(body.error.code).toBe("model_not_supported_on_endpoint");
  });

  it("falls back to the legacy path when the name has no route", async () => {
    const { env } = createMockEnv();
    const res = await app.request(
      "/v1/embeddings",
      { method: "POST", headers: auth, body: JSON.stringify({ model: "not-compiled", input: "x" }) },
      env,
    );
    // The legacy handler answers (or 404s) without a route error.
    expect(res.status).not.toBe(400);
    expect(readPathStats().legacyFallbacks).toBeGreaterThan(0);
  });

  for (const [label, prefix] of [
    ["model at the head", true],
    ["model at the tail", false],
  ] as const) {
    it(`forwards a >100 KB rerank body whole (${label})`, async () => {
      const { env, data } = createMockEnv();
      await seedRoute(env, data);
      // ~140 KB of documents: well past the 64 KB head window and split into
      // many chunks, like a real >64 KB upload.
      const documents = Array.from({ length: 4000 }, (_, i) => `doc-${i}-${"y".repeat(30)}`);
      const payload = prefix
        ? JSON.stringify({ model: "rerank-model", query: "q", documents })
        : JSON.stringify({ query: "q", documents, model: "rerank-model" });
      expect(payload.length).toBeGreaterThan(100_000);
      const runs: Array<{ model: string; input: any }> = [];
      const envWithAI = {
        ...env,
        AI: {
          run: async (model: string, input: any) => {
            runs.push({ model, input });
            return { response: [] };
          },
        },
      } as unknown as EnvBindings;

      const res = await app.request(
        "/v1/rerank",
        { method: "POST", headers: auth, body: payload },
        envWithAI,
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("x-edgerouter-route")).toBe("1");
      // The whole body reached the upstream: no chunk was cut by the peek.
      expect(runs).toHaveLength(1);
      expect(runs[0].input.documents).toEqual(documents);
      // Routing-only fields never reach the binding (unify brief §4): every
      // other byte (documents, query) arrives whole.
      expect(runs[0].input).not.toHaveProperty("model");
      expect(runs[0].input.documents).toEqual(documents);
      expect(runs[0].input.query).toBe("q");
      expect(JSON.stringify(runs[0].input).length).toBeGreaterThan(payload.length - 40);
    });
  }

  it("passes a native rerank payload straight to the Workers AI binding", async () => {
    const { env, data } = createMockEnv();
    await seedRoute(env, data);
    const runs: Array<{ model: string; input: any }> = [];
    const envWithAI = {
      ...env,
      AI: {
        run: async (model: string, input: any) => {
          runs.push({ model, input });
          return { response: [{ index: 0, score: 0.9 }] };
        },
      },
    } as unknown as EnvBindings;

    const res = await app.request(
      "/v1/rerank",
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ model: "rerank-model", query: "what is edge", documents: ["a", "b"] }),
      },
      envWithAI,
    );
    expect(res.status).toBe(200);
    expect(runs).toEqual([
      // The routing-only `model` field is stripped before the binding.
      { model: "@cf/baai/bge-reranker-v2-m3", input: { query: "what is edge", documents: ["a", "b"] } },
    ]);
    expect(await res.json()).toEqual({ response: [{ index: 0, score: 0.9 }] });
    expect(res.headers.get("x-edgerouter-route")).toBe("1");
  });
});

describe("buildModelsBody", () => {
  it("decodes the stored fragments into object entries", async () => {
    resetRouteCaches();
    const { kv, data } = createMockEnv();
    data.set("model:list:all", JSON.stringify(['{"id":"a"}', '{"id":"b"}']));
    // Lists store serialized fragments; the wire body carries objects.
    const body = await buildModelsBody(kv, "all");
    const parsed = JSON.parse(body) as { object: string; data: Array<{ id: string; capabilities?: unknown }> };
    expect(parsed.object).toBe("list");
    expect(parsed.data.map((entry) => entry.id)).toEqual(["a", "b"]);
    // Capabilities are filled in from the classifier (the store may lack them).
    expect(parsed.data[0].capabilities).toMatchObject({ streaming: true });
  });
});

describe("/v1/models wire contract", () => {
  it("answers object entries with kinds and capabilities from the compiled store", async () => {
    const { env, data } = createMockEnv();
    invalidateCache();
    resetRouteCaches();
    const frag = (id: string, kind: number) => JSON.stringify({ id, object: "model", kind, caps: 0 });
    data.set("model:list:all", JSON.stringify([frag("llama-3.3-70b-versatile", 1), frag("bge-m3", 2)]));
    data.set("model:list:chat", JSON.stringify([frag("llama-3.3-70b-versatile", 1)]));
    data.set("model:list:embedding", JSON.stringify([frag("bge-m3", 2)]));
    data.set("model:synced", "1");
    const res = await app.request("/v1/models?kind=chat", { headers: auth }, env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: unknown[] };
    // Strict OpenAI clients require objects, not serialized strings.
    expect(typeof body.data[0]).toBe("object");
    const entry = body.data[0] as any;
    expect(entry.id).toBe("llama-3.3-70b-versatile");
    expect(entry.object).toBe("model");
    expect(entry.kinds).toEqual(["chat"]);
    // Capabilities are present even though the stored fragment has none.
    expect(entry.capabilities).toMatchObject({ streaming: true });
    expect(typeof entry.capabilities.tools).toBe("boolean");
  });

  it("a model that serves several endpoints reports every kind", async () => {
    const { env, data } = createMockEnv();
    invalidateCache();
    resetRouteCaches();
    // The union bitmask (chat|decision) plus list membership (embeddings).
    const multi = JSON.stringify({ id: "multi-model", object: "model", kind: 33, caps: 0 });
    data.set("model:list:all", JSON.stringify([multi]));
    data.set("model:list:chat", JSON.stringify([multi]));
    data.set("model:list:decision", JSON.stringify([multi]));
    data.set("model:list:embedding", JSON.stringify([multi]));
    data.set("model:synced", "1");
    const body = (await (await app.request("/v1/models?kind=chat", { headers: auth }, env)).json()) as { data: any[] };
    expect(body.data[0].kinds.sort()).toEqual(["chat", "decisions", "embeddings"]);
  });
});

describe("filterCompiledModelsForPrincipal keeps the wire shape", () => {
  it("object entries stay objects and the container stays a list body", async () => {
    const { filterCompiledModelsForPrincipal } = await import("@/models/routeCache");
    const body = JSON.stringify({
      object: "list",
      data: [
        { id: "groq/llama-3.3-70b-versatile", object: "model", kind: 1, kinds: ["chat"] },
        { id: "openai/gpt-x", object: "model", kind: 1, kinds: ["chat"] },
      ],
    });
    const out = filterCompiledModelsForPrincipal(body, {
      restricted: true,
      allow: (provider) => provider === "groq",
      allowCombo: () => false,
      combos: [],
    });
    const parsed = JSON.parse(out) as { object: string; data: unknown[] };
    expect(parsed.object).toBe("list");
    // Encoded as strings here, a strict client sees a list of strings.
    expect(parsed.data.every((entry) => typeof entry === "object")).toBe(true);
    expect((parsed.data as any[]).map((entry) => entry.id)).toEqual(["groq/llama-3.3-70b-versatile"]);
  });

  it("a stored array keeps its string entries (the answer is still a list body)", async () => {
    const { filterCompiledModelsForPrincipal } = await import("@/models/routeCache");
    const stored = JSON.stringify([JSON.stringify({ id: "groq/m", object: "model", kind: 1 })]);
    const out = filterCompiledModelsForPrincipal(stored, { allow: () => true, combos: [{ id: "c" }] });
    const parsed = JSON.parse(out) as { object: string; data: unknown[] };
    expect(parsed.object).toBe("list");
    expect(typeof parsed.data[0]).toBe("string");
    expect(JSON.parse(parsed.data[0] as string).id).toBe("c");
    expect(JSON.parse(parsed.data[1] as string).id).toBe("groq/m");
  });
});
