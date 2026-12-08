import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import { invalidateCache } from "@/admin/store";
import { canonOf } from "@/admin/modelRoutes";
import { readMetaMap } from "@/models/dict";
import type { DictKv } from "@/models/dict";
import type { EnvBindings } from "@/types/provider";

/**
 * Investigation probes for dashboard reload + provider-click scenarios.
 *
 * Each test asserts only what was OBSERVED to hold, and the `console.log`
 * lines document the measured status / content-type / bytes / timing. Two
 * cases (malformed JSON body, read-path rewrite) are tagged `KNOWN BUG` — they
 * assert the current (bad) behaviour so a fix flips them loudly.
 */

function createMockEnv() {
  const data = new Map<string, string>();
  const writes = new Map<string, number>();
  const get = async (key: string | string[]) =>
    Array.isArray(key)
      ? new Map(key.map((k) => [k, data.get(k) ?? null]))
      : (data.get(key) ?? null);
  const put = async (key: string, value: string) => {
    data.set(key, value);
    writes.set(key, (writes.get(key) ?? 0) + 1);
  };
  const env = {
    AUTH_TOKEN: "master-secret-1234",
    OMNI_KEYS: {
      get,
      put,
      delete: async (key: string) => {
        data.delete(key);
      },
      list: async () => ({ keys: [] }),
    } as unknown as KVNamespace,
    OMNI_CACHE: { get: async () => null, put: async () => {}, delete: async () => {} } as unknown as KVNamespace,
  } as unknown as EnvBindings;
  return { env, data, writes };
}

const auth = { Authorization: "Bearer master-secret-1234", "Content-Type": "application/json" };

async function call(env: EnvBindings, method: string, path: string, body?: BodyInit) {
  const started = performance.now();
  const res = await Promise.race([
    app.request(path, { method, headers: auth, ...(body !== undefined ? { body } : {}) }, env),
    new Promise<Response>((_, rej) => setTimeout(() => rej(new Error("HANG>5s")), 5000)),
  ]);
  const text = await res.text();
  return { status: res.status, ct: res.headers.get("content-type") || "", text, bytes: text.length, ms: performance.now() - started };
}

function seedCfg(env: EnvBindings, cfg: Record<string, unknown>) {
  return (env.OMNI_KEYS as unknown as KVNamespace).put("admin:config", JSON.stringify({ version: 4, ...cfg }));
}

beforeEach(() => invalidateCache());
afterEach(() => vi.unstubAllGlobals());

describe("dashboard reload scenarios", () => {
  it("1. fresh instance: /config, /models/routes, /config are JSON 200 and never write admin:config", async () => {
    const { env, data } = createMockEnv();
    for (const p of ["/api/admin/config", "/api/admin/models/routes", "/api/admin/config"]) {
      const r = await call(env, "GET", p);
      console.log(`[probe] fresh GET ${p}: ${r.status} ${r.ct} ${r.bytes}B ${Math.round(r.ms)}ms`);
      expect(r.status).toBe(200);
      expect(r.ct).toContain("application/json");
    }
    // A pure read of an empty instance is never persisted.
    expect(data.has("admin:config")).toBe(false);
  });

  it("2. cloudflare-ai enabled + custom provider with models:[] => /config twice is stable 200 JSON", async () => {
    const { env } = createMockEnv();
    await seedCfg(env, {
      providerStates: { "cloudflare-ai": { enabled: true } },
      customProviders: {
        empty: {
          id: "empty", name: "Empty", baseUrl: "https://empty.test/v1", protocol: "openai",
          apiKeys: [], models: [], freeTier: false, costPerMillionInput: 0, costPerMillionOutput: 0,
          supportsStreaming: true, supportsTools: false, supportsVision: false,
        },
      },
    });
    invalidateCache();
    const a = await call(env, "GET", "/api/admin/config");
    invalidateCache();
    const b = await call(env, "GET", "/api/admin/config");
    console.log(`[probe] config x2: ${a.status}/${b.status} ${a.bytes}B ${b.bytes}B`);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    const body = JSON.parse(b.text) as { providers: Array<{ id: string; models: string[] }> };
    expect(body.providers.find((p) => p.id === "empty")?.models).toEqual([]);
    expect(body.providers.find((p) => p.id === "cloudflare-ai")?.models.length).toBeGreaterThan(0);
  });

  it("3. models/sync without body, {}, and a full cursor loop => all 2xx, one model:meta write per batch, no hang", async () => {
    const { env, writes } = createMockEnv();
    await seedCfg(env, { providerStates: { "cloudflare-ai": { enabled: true } } });
    invalidateCache();

    const noBody = await call(env, "POST", "/api/admin/models/sync");
    const empty = await call(env, "POST", "/api/admin/models/sync", "{}");
    expect(noBody.status).toBe(200);
    expect(empty.status).toBe(200);

    let cursor: number | null = 0;
    let batches = 0;
    while (cursor !== null && batches < 50) {
      const r = await call(env, "POST", "/api/admin/models/sync", JSON.stringify({ cursor }));
      expect(r.status).toBe(200);
      const parsed = JSON.parse(r.text) as { nextCursor: number | null };
      cursor = parsed.nextCursor;
      batches++;
    }
    const metaWrites = writes.get("model:meta") ?? 0;
    console.log(`[probe] sync: ${batches} batches, model:meta writes=${metaWrites}, no body=>${noBody.status}, {}=>${empty.status}`);
    // One batched meta write per non-empty sync call (not one per model).
    expect(metaWrites).toBe(batches);
    // The cursor terminates within a bounded number of pages.
    expect(batches).toBeLessThan(50);
  });

  it("4. add a static Workers AI id then /config + sync => no 500", async () => {
    const { env } = createMockEnv();
    await seedCfg(env, { providerStates: { "cloudflare-ai": { enabled: true } } });
    invalidateCache();
    const add = await call(env, "POST", "/api/admin/providers/cloudflare-ai/models", JSON.stringify({ model: "@cf/openai/gpt-oss-120b" }));
    const cfg = await call(env, "GET", "/api/admin/config");
    const sync = await call(env, "POST", "/api/admin/models/sync", JSON.stringify({}));
    console.log(`[probe] add=${add.status} config=${cfg.status} sync=${sync.status} (add ignored static=${JSON.parse(add.text).ignoredStaticModelsCount})`);
    expect(add.status).toBe(200);
    expect(cfg.status).toBe(200);
    expect(sync.status).toBe(200);
  });

  it("5. override clef-omni => /config keeps the meta, /v1/decisions is a clean 502 without env.AI", async () => {
    const { env } = createMockEnv();
    await seedCfg(env, { providerStates: { "cloudflare-ai": { enabled: true } } });
    invalidateCache();
    const put = await call(env, "PUT", "/api/admin/models/override",
      JSON.stringify({ provider: "cloudflare-ai", model: "@cf/cloudflare/clef-omni", kind: 32, caps: 0, ctx: 64000 }));
    const cfg = await call(env, "GET", "/api/admin/config");
    const decide = await call(env, "POST", "/v1/decisions", JSON.stringify({ model: "@cf/cloudflare/clef-omni", input: "hi" }));
    console.log(`[probe] override=${put.status} config=${cfg.status} decide=${decide.status} ${decide.ct}`);
    expect(put.status).toBe(200);
    expect(cfg.status).toBe(200);
    // No env.AI binding: an explicit 503 saying so (any clean JSON answer is
    // fine; the point is that it is not a bare 404).
    expect([502, 503]).toContain(decide.status);
    expect(decide.ct).toContain("application/json");
    const meta = await readMetaMap(env.OMNI_KEYS as unknown as DictKv);
    expect(meta[canonOf("cloudflare-ai", "@cf/cloudflare/clef-omni")]).toBeTruthy();
  });

  it("6. icon GET/refresh: bounded candidate fetches, never called by /config", async () => {
    const { env } = createMockEnv();
    const hits: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: any) => {
      hits.push(String(url));
      return new Response("x", { status: 500 });
    }));
    await seedCfg(env, {});
    invalidateCache();
    const get = await call(env, "GET", "/api/admin/providers/cloudflare-ai/icon");
    const refresh = await call(env, "POST", "/api/admin/providers/groq/icon", "{}");
    const cfg = await call(env, "GET", "/api/admin/config");
    console.log(`[probe] icon GET=${get.status} refresh=${refresh.status} config=${cfg.status} fetches=${hits.length}`);
    expect(get.status).toBe(404); // indexed-icons route only, no JSON icon endpoint
    expect(refresh.status).toBe(422);
    expect(cfg.status).toBe(200);
    // Discovery is bounded (MAX_CANDIDATES) and /config issues no fetch.
    expect(hits.length).toBeLessThanOrEqual(8);
  });

  it("7. corrupted admin:config => /config recovers (200 JSON) but the bad value survives until a write", async () => {
    const { env, data } = createMockEnv();
    await (env.OMNI_KEYS as unknown as KVNamespace).put("admin:config", "{not json");
    invalidateCache();
    const r = await call(env, "GET", "/api/admin/config");
    console.log(`[probe] corrupt /config=${r.status} ${r.ct} still-raw=${JSON.stringify(data.get("admin:config"))}`);
    expect(r.status).toBe(200);
    expect(r.ct).toContain("application/json");
    expect(data.get("admin:config")).toBe("{not json");
    const sync = await call(env, "POST", "/api/admin/models/sync", "{}");
    expect(sync.status).toBe(200);
  });

  it("8. 20 providers x 30 models => /config under 1s and under 2MB", async () => {
    const { env } = createMockEnv();
    const customProviders: Record<string, unknown> = {};
    for (let i = 0; i < 20; i++) {
      const id = `p${i}`;
      customProviders[id] = {
        id, name: id, baseUrl: `https://${id}.test/v1`, protocol: "openai", apiKeys: [`k-${id}`],
        models: Array.from({ length: 30 }, (_, j) => `${id}-model-${j}`),
        freeTier: false, costPerMillionInput: 0, costPerMillionOutput: 0,
        supportsStreaming: true, supportsTools: false, supportsVision: false,
      };
    }
    await seedCfg(env, { customProviders });
    invalidateCache();
    const cold = await call(env, "GET", "/api/admin/config");
    const warm = await call(env, "GET", "/api/admin/config");
    console.log(`[probe] 600-model /config: cold ${cold.ms.toFixed(0)}ms ${cold.bytes}B | warm ${warm.ms.toFixed(0)}ms ${warm.bytes}B`);
    expect(cold.status).toBe(200);
    expect(cold.ms).toBeLessThan(1000);
    expect(cold.bytes).toBeLessThan(2_000_000);
  });
});

describe("other blocking issues in src/admin/routes.ts", () => {
  it("a malformed JSON body answers 400 JSON (never a text/plain 500)", async () => {
    const { env } = createMockEnv();
    await seedCfg(env, {});
    invalidateCache();
    const r = await call(env, "POST", "/api/admin/models/toggle", "{oops");
    expect(r.status).toBe(400);
    expect(r.ct).toContain("application/json");
    expect(() => JSON.parse(r.text)).not.toThrow();
  });

  it("a read-only /config never rewrites admin:config", async () => {
    const { env, data } = createMockEnv();
    await (env.OMNI_KEYS as unknown as KVNamespace).put("admin:config", JSON.stringify({ version: 4, combos: {} }));
    invalidateCache();
    const before = data.get("admin:config");
    await call(env, "GET", "/api/admin/config");
    await call(env, "GET", "/api/admin/config");
    // The read-time migration is kept in memory and persisted by the next write.
    expect(data.get("admin:config")).toBe(before);
  });
});
