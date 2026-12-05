import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import {
  getAdminConfig,
  invalidateCache,
  mutateAdminConfig,
  setStoredProviderCredentials,
} from "@/admin/store";
import { canonOf, providerModelList } from "@/admin/modelRoutes";
import { ROUTE_PREFIX } from "@/models/compile";
import { readMetaMap } from "@/models/dict";
import { resetRouteCaches } from "@/models/routeCache";
import { getStaticCatalog } from "@/config/modelRegistry";
import { PROVIDER_REGISTRY } from "@/config/providers";
import type { DictKv } from "@/models/dict";
import type { EnvBindings } from "@/types/provider";

/**
 * Admin write path regressions:
 *  1. global `POST /admin/models` compiles the new id;
 *  2. `POST /admin/models/toggle-batch` does one write + one compile/remove pass;
 *  3. `test-models` uses the same list as `enabledTargets` (static catalog included);
 *  4. `fetch-models` sync keeps admin-added models and prior removals.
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

/** An OpenAI-compatible custom provider with a single model. */
async function seedCustomProvider(env: EnvBindings, id: string, models: string[]) {
  await mutateAdminConfig(env, (cfg) => {
    cfg.providerStates = { ...(cfg.providerStates || {}), [id]: { enabled: true } };
    cfg.customProviders = {
      ...(cfg.customProviders || {}),
      [id]: {
        id,
        name: id,
        baseUrl: `https://${id}.test/v1`,
        protocol: "openai",
        apiKeys: [],
        models,
        freeTier: false,
        costPerMillionInput: 0,
        costPerMillionOutput: 0,
        supportsStreaming: true,
        supportsTools: false,
        supportsVision: false,
      },
    } as never;
  });
  await setStoredProviderCredentials(env, id, [{ apiKey: `${id}-key` }]);
  invalidateCache();
}

/** Parses an ndjson response body into the JSON objects it streamed. */
function ndjson(text: string): any[] {
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

beforeEach(() => {
  invalidateCache();
  resetRouteCaches();
});
afterEach(() => vi.unstubAllGlobals());

describe("global model add compiles the route", () => {
  it("POST /admin/models writes model:meta and model:route:* for the new id", async () => {
    const { env, data } = createMockEnv();
    // A provider must be enabled to compile; a custom one is seeded, and the
    // id is also added globally (previously this endpoint never compiled).
    await seedCustomProvider(env, "acme", ["acme-existing"]);

    const res = await app.request(
      "/api/admin/models",
      { method: "POST", headers: auth, body: JSON.stringify({ provider: "acme", model: "acme-brand-new" }) },
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      compiled?: { routes: number };
      provider: string;
      model: string;
    };
    expect(body.ok).toBe(true);
    expect(body.provider).toBe("acme");
    expect(body.model).toBe("acme-brand-new");
    // The write path now reports a compile summary (was absent before).
    expect(body.compiled?.routes).toBeGreaterThan(0);

    const meta = await readMetaMap(env.OMNI_KEYS as unknown as DictKv);
    const canon = canonOf("acme", "acme-brand-new");
    expect(meta[canon]).toBeTruthy();
    expect(data.has(`${ROUTE_PREFIX}${canon}`)).toBe(true);

    // The id is enabled (its stale state was cleared) and listed on the provider.
    const cfg = await getAdminConfig(env);
    expect(cfg.modelStates["acme/acme-brand-new"]?.enabled ?? true).not.toBe(false);
    expect(cfg.customProviders.acme.models).toContain("acme-brand-new");
  });

  it("compiles a model added to an enabled built-in provider", async () => {
    const { env, data } = createMockEnv();
    await mutateAdminConfig(env, (cfg) => {
      cfg.providerStates = { ...(cfg.providerStates || {}), groq: { enabled: true } };
    });

    const res = await app.request(
      "/api/admin/models",
      { method: "POST", headers: auth, body: JSON.stringify({ provider: "groq", model: "acme-brand-new" }) },
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { compiled?: { routes: number } };
    expect(body.compiled?.routes).toBeGreaterThan(0);

    const meta = await readMetaMap(env.OMNI_KEYS as unknown as DictKv);
    const canon = canonOf("groq", "acme-brand-new");
    expect(meta[canon]).toBeTruthy();
    expect(data.has(`${ROUTE_PREFIX}${canon}`)).toBe(true);
  });
});

describe("batch toggle", () => {
  it("disables many models in one call and reports exactly those disabled", async () => {
    const { env } = createMockEnv();
    const models = ["m-0", "m-1", "m-2"];
    await seedCustomProvider(env, "bay", models);

    const res = await app.request(
      "/api/admin/models/toggle-batch",
      { method: "POST", headers: auth, body: JSON.stringify({ provider: "bay", models, enabled: false }) },
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      disabled: string[];
      models: Array<{ model: string; enabled: boolean }>;
    };
    expect(body.ok).toBe(true);
    expect(body.disabled.sort()).toEqual([...models].sort());
    expect(body.models.every((m) => m.enabled === false)).toBe(true);

    const cfg = await getAdminConfig(env);
    for (const model of models) {
      expect(cfg.modelStates[`bay/${model}`]?.enabled).toBe(false);
    }
  });

  it("reports zero disabled when enabling an already-enabled list", async () => {
    const { env } = createMockEnv();
    await seedCustomProvider(env, "bay", ["m-0"]);

    const res = await app.request(
      "/api/admin/models/toggle-batch",
      { method: "POST", headers: auth, body: JSON.stringify({ provider: "bay", models: ["m-0"], enabled: true }) },
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { disabled: string[] };
    expect(body.disabled).toEqual([]);
  });

  it("rejects a request without models", async () => {
    const { env } = createMockEnv();
    const res = await app.request(
      "/api/admin/models/toggle-batch",
      { method: "POST", headers: auth, body: JSON.stringify({ provider: "bay", models: [] }) },
      env,
    );
    expect(res.status).toBe(400);
  });

  it("no-ops transiently: leave a provider with an empty enabled list, then re-enable in one call", async () => {
    const { env } = createMockEnv();
    const models = ["m-0", "m-1", "m-2"];
    await seedCustomProvider(env, "bay", models);

    // Disable everything: an empty compile would throw, so the batch must only
    // take the remove path — no spurious compile failures.
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await app.request(
        "/api/admin/models/toggle-batch",
        { method: "POST", headers: auth, body: JSON.stringify({ provider: "bay", models, enabled: false }) },
        env,
      );
      expect(errorSpy).not.toHaveBeenCalled();

      // Then re-enable all in a single call.
      const res = await app.request(
        "/api/admin/models/toggle-batch",
        { method: "POST", headers: auth, body: JSON.stringify({ provider: "bay", models, enabled: true }) },
        env,
      );
      expect(res.status).toBe(200);
      const cfg = await getAdminConfig(env);
      for (const model of models) expect(cfg.modelStates[`bay/${model}`]?.enabled).toBe(true);
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe("test-models discovery uses the catalog", () => {
  it("returns the cloudflare-ai static catalog (≥ 20 ids) and excludes a disabled model", async () => {
    const { env } = createMockEnv();
    const catalog = getStaticCatalog("cloudflare-ai");
    expect(catalog.length).toBeGreaterThanOrEqual(20);
    const disabledModel = catalog[0];
    // The static catalog is the source for cloudflare-ai (its registry is empty).
    expect(PROVIDER_REGISTRY["cloudflare-ai"].models).toEqual([]);

    await mutateAdminConfig(env, (cfg) => {
      cfg.modelStates[`cloudflare-ai/${disabledModel}`] = { enabled: false };
    });
    invalidateCache();

    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      // Every discovered model must reach the test loop: answer each fetch so the
      // stream flags exactly one `result` per discovered model (no chat-kind
      // spot-check can drop a row before it is reported). The retry delay is
      // driven by fake timers so the test does not wait a second per model.
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(JSON.stringify({ ok: true }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            }),
        ),
      );

      const pending = app.request(
        "/api/admin/providers/cloudflare-ai/test-models",
        { method: "POST", headers: auth, body: "{}" },
        env,
      );
      const res = await vi.runAllTimersAsync().then(() => pending);
      expect(res.status).toBe(200);
      // One result per discovered model, and exactly the union `enabledTargets`
      // compiles: every catalog id is tested, the disabled one is not.
      const expected = catalog.filter((m) => m !== disabledModel);
      expect(res.headers.get("content-type")).toContain("ndjson");
      const text = await res.text();
      const lines = ndjson(text);
      const startLine = lines[0] as { total: number; skipped: number };
      const tested = [
        ...lines.filter((l) => l.type === "result").map((l) => l.result.model as string),
        ...((lines[lines.length - 1] as { skipped?: string[] }).skipped ?? []),
      ];
      expect(startLine.total + startLine.skipped).toBeGreaterThanOrEqual(20);
      expect(new Set(tested)).toEqual(new Set(expected));
      expect(tested).not.toContain(disabledModel);
    } finally {
      vi.useRealTimers();
    }
  });

  it("providerModelList mirrors enabledTargets for cloudflare-ai", async () => {
    const { env } = createMockEnv();
    const cfg = await getAdminConfig(env);
    const list = providerModelList(cfg, "cloudflare-ai");
    expect(list.length).toBeGreaterThanOrEqual(20);
    expect(list).toEqual(expect.arrayContaining(getStaticCatalog("cloudflare-ai")));
  });
});

describe("fetch-models sync keeps admin edits", () => {
  it("keeps a manually added model the upstream listing does not return", async () => {
    const { env } = createMockEnv();

    await app.request(
      "/api/admin/providers/groq/keys",
      { method: "POST", headers: auth, body: JSON.stringify({ keys: ["gsk_sync_test_1234"] }) },
      env,
    );
    // Admin adds a model by hand (also compiles it).
    await app.request(
      "/api/admin/providers/groq/models",
      { method: "POST", headers: auth, body: JSON.stringify({ model: "manually-added-model" }) },
      env,
    );

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes("api.groq.com/openai/v1/models")) {
          return new Response(
            JSON.stringify({ data: [{ id: "llama-3.3-70b-versatile" }, { id: "new-groq-model-2026" }] }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("{}", { status: 404 });
      }),
    );

    const syncRes = await app.request(
      "/api/admin/providers/groq/fetch-models",
      { method: "POST", headers: auth, body: JSON.stringify({}) },
      env,
    );
    expect(syncRes.status).toBe(200);
    const syncJson = (await syncRes.json()) as { synced: boolean };
    expect(syncJson.synced).toBe(true);

    const cfg = await getAdminConfig(env);
    // The upstream model is now a custom model, and the hand-added one survived.
    expect(cfg.customModels.groq).toEqual(
      expect.arrayContaining(["new-groq-model-2026", "manually-added-model"]),
    );
    // The static model the upstream no longer lists remains hidden.
    expect(cfg.removedModels.groq ?? []).toContain("llama-3.1-8b-instant");
  });

  it("does not resurrect a static model removed by the admin", async () => {
    const { env } = createMockEnv();

    await app.request(
      "/api/admin/providers/groq/keys",
      { method: "POST", headers: auth, body: JSON.stringify({ keys: ["gsk_sync_test_1234"] }) },
      env,
    );
    // The admin explicitly removes a static model.
    await app.request(
      "/api/admin/providers/groq/models",
      { method: "DELETE", headers: auth, body: JSON.stringify({ model: "llama-3.1-8b-instant" }) },
      env,
    );

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes("api.groq.com/openai/v1/models")) {
          // Upstream still lists it.
          return new Response(
            JSON.stringify({ data: [{ id: "llama-3.3-70b-versatile" }, { id: "llama-3.1-8b-instant" }] }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("{}", { status: 404 });
      }),
    );

    const syncRes = await app.request(
      "/api/admin/providers/groq/fetch-models",
      { method: "POST", headers: auth, body: JSON.stringify({}) },
      env,
    );
    expect(syncRes.status).toBe(200);

    const cfg = await getAdminConfig(env);
    expect(cfg.removedModels.groq ?? []).toContain("llama-3.1-8b-instant");
  });
});
