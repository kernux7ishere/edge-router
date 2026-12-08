import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import {
  invalidateCache,
  mutateAdminConfig,
  setStoredProviderCredentials,
} from "@/admin/store";
import { canonOf } from "@/admin/modelRoutes";
import { ROUTE_PREFIX, SYNCED_KEY, compileTargets, readSynced } from "@/models/compile";
import { readMetaMap } from "@/models/dict";
import { resetRouteCaches } from "@/models/routeCache";
import type { DictKv } from "@/models/dict";
import type { EnvBindings } from "@/types/provider";
import { canonLookupKey, capsList, ctxLabel } from "@web/lib/modelMeta";

/**
 * Phase 5: classification badges + override endpoint + `/v1/models` gated on
 * the `model:synced` flag.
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
  return { env, data };
}

const auth = { Authorization: "Bearer master-secret-1234", "Content-Type": "application/json" };

/** A custom provider row the override flow can compile against. */
async function seedProvider(env: EnvBindings) {
  await mutateAdminConfig(env, (cfg) => {
    cfg.providerStates = { ...(cfg.providerStates || {}), acme: { enabled: true } };
    cfg.customProviders = {
      ...(cfg.customProviders || {}),
      acme: {
        id: "acme",
        name: "Acme",
        baseUrl: "https://acme.test/v1",
        protocol: "openai",
        apiKeys: [],
        models: ["acme-model"],
        freeTier: false,
        costPerMillionInput: 0,
        costPerMillionOutput: 0,
        supportsStreaming: true,
        supportsTools: true,
        supportsVision: false,
      },
    } as never;
  });
  await setStoredProviderCredentials(env, "acme", [{ apiKey: "k-acme" }]);
  invalidateCache();
}

beforeEach(() => {
  invalidateCache();
  resetRouteCaches();
});
afterEach(() => vi.unstubAllGlobals());

describe("override endpoint", () => {
  it("writes src = override and applies kind/caps/ctx to the route", async () => {
    const { env, data } = createMockEnv();
    await seedProvider(env);
    await compileTargets(env.OMNI_KEYS as unknown as DictKv, [
      { providerId: "acme", modelId: "acme-model" },
    ]);
    const key = canonOf("acme", "acme-model");
    const before = await readMetaMap(env.OMNI_KEYS as unknown as DictKv);
    expect(before[key][3]).not.toBe(0);

    const res = await app.request(
      "/api/admin/models/override",
      {
        method: "PUT",
        headers: auth,
        body: JSON.stringify({
          provider: "acme",
          model: "acme-model",
          kind: 2, // embedding
          caps: 1 | 2, // tools | vision
          ctx: 8192,
        }),
      },
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; override: unknown };
    expect(body.ok).toBe(true);

    const after = (await readMetaMap(env.OMNI_KEYS as unknown as DictKv))[key];
    expect(after[0]).toBe(2);
    expect(after[1]).toBe(3);
    expect(after[2]).toBe(8192);
    expect(after[3]).toBe(0); // src = override
    // The route was re-compiled with the manual kind.
    const route = JSON.parse(data.get(`${ROUTE_PREFIX}${key}`)!) as { k: number };
    expect(route.k).toBe(2);
  });

  it("rejects requests without provider or model", async () => {
    const { env } = createMockEnv();
    const res = await app.request(
      "/api/admin/models/override",
      { method: "PUT", headers: auth, body: JSON.stringify({ model: "x", kind: 1 }) },
      env,
    );
    expect(res.status).toBe(400);
  });

  it("reset drops the override and reclassifies from the rules", async () => {
    const { env } = createMockEnv();
    await seedProvider(env);
    await compileTargets(env.OMNI_KEYS as unknown as DictKv, [
      { providerId: "acme", modelId: "acme-model" },
    ]);
    const key = canonOf("acme", "acme-model");
    await app.request(
      "/api/admin/models/override",
      {
        method: "PUT",
        headers: auth,
        body: JSON.stringify({ provider: "acme", model: "acme-model", kind: 64 }),
      },
      env,
    );
    expect((await readMetaMap(env.OMNI_KEYS as unknown as DictKv))[key][3]).toBe(0);

    const res = await app.request(
      "/api/admin/models/override",
      { method: "PUT", headers: auth, body: JSON.stringify({ provider: "acme", model: "acme-model", reset: true }) },
      env,
    );
    expect(res.status).toBe(200);
    const meta = (await readMetaMap(env.OMNI_KEYS as unknown as DictKv))[key];
    expect(meta[3]).not.toBe(0);
    expect(meta[0]).not.toBe(64);
  });
});

describe("modelSynced gate", () => {
  it("is false until the flag is stored", async () => {
    const { env, data } = createMockEnv();
    expect(await readSynced(env.OMNI_KEYS as unknown as DictKv)).toBe(false);
    data.set(SYNCED_KEY, "1");
    expect(await readSynced(env.OMNI_KEYS as unknown as DictKv)).toBe(true);
  });

  it("/v1/models keeps the legacy catalog when compiled lists exist but not synced", async () => {
    const { env } = createMockEnv();
    await seedProvider(env);
    await compileTargets(env.OMNI_KEYS as unknown as DictKv, [
      { providerId: "acme", modelId: "acme-model" },
    ]);
    const res = await app.request("/v1/models", { headers: auth }, env);
    expect(res.status).toBe(200);
    // The legacy (body pipeline) path answered, and says so.
    expect(res.headers.get("X-EdgeRouter-Models")).toBe("catalog");
    expect(res.headers.get("X-EdgeRouter-Models-Fallback")).toBe("not-synced");
  });

  it("/v1/models serves the compiled list once synced", async () => {
    const { env, data } = createMockEnv();
    await seedProvider(env);
    await compileTargets(env.OMNI_KEYS as unknown as DictKv, [
      { providerId: "acme", modelId: "acme-model" },
    ]);
    data.set(SYNCED_KEY, "1");
    const res = await app.request("/v1/models", { headers: auth }, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("X-EdgeRouter-Models")).toBe("routes");
    expect(((await res.json()) as { data: unknown[] }).data.length).toBeGreaterThan(0);
  });
});

describe("config exposes classification", () => {
  it("returns modelMeta entries and modelSynced", async () => {
    const { env } = createMockEnv();
    await seedProvider(env);
    await compileTargets(env.OMNI_KEYS as unknown as DictKv, [
      { providerId: "acme", modelId: "acme-model" },
    ]);
    const res = await app.request("/api/admin/config", { headers: auth }, env);
    expect(res.status).toBe(200);
    const cfg = (await res.json()) as {
      modelMeta?: Record<string, number[]>;
      modelSynced?: boolean;
    };
    expect(cfg.modelSynced).toBe(false);
    const tuple = Object.values(cfg.modelMeta || {})[0];
    expect(tuple).toHaveLength(5);
    expect(tuple[1]).toBeGreaterThanOrEqual(0);
  });
});

describe("web helpers", () => {
  it("canonLookupKey matches compiled canonical ids", async () => {
    const data = new Map<string, string>();
    const kv = {
      get: async (k: string | string[]) =>
        Array.isArray(k)
          ? new Map(k.map((x) => [x, data.get(x) ?? null]))
          : (data.get(k) ?? null),
      put: async (k: string, v: string) => {
        data.set(k, v);
      },
    } as unknown as DictKv;
    const result = await compileTargets(kv, [
      { providerId: "river", modelId: "deepseek-ai/DeepSeek-V3" },
      { providerId: "cf", modelId: "@cf/meta/llama-3-8b-instruct" },
    ]);
    expect(result.names.length).toBeGreaterThan(0);
    for (const name of result.names) expect(data.has(`${ROUTE_PREFIX}${name}`)).toBe(true);
    const deepseek = canonLookupKey("river", "deepseek-ai/DeepSeek-V3");
    const llama = canonLookupKey("cf", "@cf/meta/llama-3-8b-instruct");
    expect(deepseek).toBe("deepseek-v3");
    expect(llama).toBe("llama-3-8b-instruct");
    expect(result.names).toContain(deepseek);
    expect(result.names).toContain(llama);
  });

  it("decodes ctx and caps labels", () => {
    expect(ctxLabel(0)).toBe("?");
    expect(ctxLabel(32_768)).toBe("33k");
    expect(ctxLabel(1_000_000)).toBe("1M");
    expect(capsList(1 | 4)).toEqual(["tools", "reasoning"]);
    expect(capsList(0)).toEqual([]);
  });
});

describe("banner sync (built-in, cursor loop)", () => {
  it("sets model:synced on the last page of a built-in sync only", async () => {
    const { env, data } = createMockEnv();
    await seedProvider(env);
    // Reclassify rewrites rows but is not a full pass: never marks synced.
    const reclass = await app.request(
      "/api/admin/models/reclassify",
      { method: "POST", headers: auth, body: JSON.stringify({ forceDict: true }) },
      env,
    );
    expect(reclass.status).toBe(200);
    expect(data.get(SYNCED_KEY)).toBeUndefined();

    // The banner loops the cursor (one batch of ≤ 30 models per request).
    let cursor: number | undefined;
    let pages = 0;
    let last: { nextCursor: number | null; synced: boolean } | null = null;
    while (pages < 50) {
      pages++;
      const sync = await app.request(
        "/api/admin/models/sync",
        { method: "POST", headers: auth, body: JSON.stringify(cursor === undefined ? {} : { cursor }) },
        env,
      );
      expect(sync.status).toBe(200);
      last = (await sync.json()) as { nextCursor: number | null; synced: boolean };
      if (last.nextCursor === null) break;

      // Intermediate pages must not flip the flag yet.
      expect(data.get(SYNCED_KEY)).toBeUndefined();
      cursor = last.nextCursor;
    }
    expect(last?.nextCursor).toBeNull();
    expect(last?.synced).toBe(true);
    expect(data.get(SYNCED_KEY)).toBe("1");
    expect(pages).toBeGreaterThan(1);
  });

  it("a provider-scoped sync does not mark the lists authoritative", async () => {
    const { env, data } = createMockEnv();
    await seedProvider(env);
    const sync = await app.request(
      "/api/admin/models/sync",
      { method: "POST", headers: auth, body: JSON.stringify({ provider: "acme" }) },
      env,
    );
    expect(sync.status).toBe(200);
    expect(data.get(SYNCED_KEY)).toBeUndefined();
  });
});

describe("legacy catalog honours ?kind=", () => {
  it("?kind=chat excludes image/embedding models and ?kind=images returns only images", async () => {
    const { env } = createMockEnv();
    // No compiled store: the catalog answers (and says so).
    const chat = await app.request("/v1/models?kind=chat", { headers: auth }, env);
    expect(chat.headers.get("x-edgerouter-models")).toBe("catalog");
    const chatBody = (await chat.json()) as { data: Array<{ id: string; kinds?: string[] }> };
    const chatIds = chatBody.data.map((entry) => entry.id);
    expect(chatIds.some((id) => /flux|bge-|whisper/i.test(id))).toBe(false);

    const images = await app.request("/v1/models?kind=images", { headers: auth }, env);
    const imageBody = (await images.json()) as { data: Array<{ id: string; kinds: string[] }> };
    expect(imageBody.data.length).toBeGreaterThan(0);
    expect(imageBody.data.every((entry) => entry.kinds.includes("images"))).toBe(true);

    // Every entry carries `kinds`, so multi-capability is visible per model.
    const all = await app.request("/v1/models", { headers: auth }, env);
    const allBody = (await all.json()) as { data: Array<{ kinds?: string[] }> };
    expect(allBody.data.every((entry) => Array.isArray(entry.kinds))).toBe(true);
  });
});
