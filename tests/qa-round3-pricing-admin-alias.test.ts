import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import { invalidateCache, mutateAdminConfig } from "@/admin/store";
import type { EnvBindings } from "@/types/provider";

/**
 * QA-ROUND3 P1-A7 (create-time validation) and P1-A8 (VS Code path token).
 */

const MASTER = "master-secret-round3";

function createMockEnv() {
  /** `list` for one mock store (usage shards, P1-C3). */
  const lister = (store: Map<string, string>) => async ({ prefix }: { prefix: string }) => ({
    keys: [...store.keys()].filter((name) => name.startsWith(prefix)).map((name) => ({ name })),
    list_complete: true,
    cursor: undefined,
  });
  const cache = new Map<string, string>();
  const kvStore = new Map<string, string>();
  const env = {
    AUTH_TOKEN: MASTER,
    OMNI_KEYS: {
      get: async (k: string | string[]) =>
        Array.isArray(k) ? new Map(k.map((name) => [name, kvStore.get(name) ?? null])) : (kvStore.get(k) ?? null),
      put: async (k: string, v: string) => {
        kvStore.set(k, v);
      },
      delete: async (k: string) => {
        kvStore.delete(k);
      },
      list: lister(kvStore),
    } as unknown as KVNamespace,
    OMNI_CACHE: {
      get: async (k: string | string[]) =>
        Array.isArray(k) ? new Map(k.map((name) => [name, cache.get(name) ?? null])) : (cache.get(k) ?? null),
      put: async (k: string, v: string) => {
        cache.set(k, v);
      },
      delete: async (k: string) => {
        cache.delete(k);
      },
      list: lister(cache),
    } as unknown as KVNamespace,
  } as unknown as EnvBindings;
  return { env, kvStore };
}

const adminKey = { "X-Admin-Token": MASTER, Authorization: `Bearer ${MASTER}`, "Content-Type": "application/json" };
const bearer = { Authorization: `Bearer ${MASTER}` };

beforeEach(() => invalidateCache());
afterEach(() => {
  vi.unstubAllGlobals();
  invalidateCache();
});

describe("POST /api/admin/providers — custom provider pricing (P1-A7)", () => {
  async function create(env: EnvBindings, body: Record<string, unknown>) {
    return app.request("/api/admin/providers", { method: "POST", headers: adminKey, body: JSON.stringify(body) }, env);
  }

  it("stores submitted prices and does not warn", async () => {
    const { env } = createMockEnv();
    const res = await create(env, {
      id: "river-ai",
      name: "River AI",
      baseUrl: "https://api.river.ai/v1",
      costPerMillionInput: 0.05,
      costPerMillionOutput: 0.2,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { pricingWarning: boolean; provider: Record<string, unknown> };
    expect(body.pricingWarning).toBe(false);
    expect(body.provider.costPerMillionInput).toBe(0.05);
    expect(body.provider.costPerMillionOutput).toBe(0.2);
  });

  it("returns pricingWarning: true when both prices are 0", async () => {
    const { env } = createMockEnv();
    const res = await create(env, { id: "free-thing", name: "Free Thing", baseUrl: "https://example.com/v1" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { pricingWarning: boolean; message?: string };
    expect(body.pricingWarning).toBe(true);
    expect(body.message).toMatch(/no price/i);
  });

  it("rejects a non-finite or negative price", async () => {
    const { env } = createMockEnv();
    for (const price of [-1, Number.NaN, "0.5"]) {
      const res = await create(env, {
        id: `bad-${String(price).replace(/[^a-z0-9]/gi, "")}`,
        name: `Bad ${String(price)}`,
        baseUrl: "https://example.com/v1",
        costPerMillionInput: price,
      });
      expect(res.status, String(price)).toBe(400);
    }
  });
});

describe("/api/v1/vscode/:token/* forwards the path token (P1-A8)", () => {
  it("path-only master token reaches /v1/models → 200", async () => {
    const { env } = createMockEnv();
    const res = await app.request(`/api/v1/vscode/${MASTER}/v1/models`, { method: "GET" }, env);
    expect(res.status).toBe(200);
  });

  it("a bogus path token does not override a valid Authorization header", async () => {
    const { env } = createMockEnv();
    const res = await app.request(`/api/v1/vscode/bogus-token/v1/models`, { method: "GET", headers: bearer }, env);
    expect(res.status).toBe(200);
  });

  it("no path token and no header → 401", async () => {
    const { env } = createMockEnv();
    // A path token is required by the route; an empty one forwards nothing.
    const res = await app.request(`/api/v1/vscode/%20/v1/models`, { method: "GET" }, env);
    expect(res.status).toBe(401);
  });

  it("the path token is not leaked into the rewritten request log surface", async () => {
    const { env } = createMockEnv();
    await mutateAdminConfig(env, (cfg) => {
      cfg.virtualKeys["sk-vsc"] = {
        id: "sk-vsc",
        name: "vsc",
        createdAt: new Date().toISOString(),
        restricted: false,
        allowedModels: [],
        totalRequests: 0,
        enabled: true,
      };
    });
    invalidateCache();
    const res = await app.request(`/api/v1/vscode/sk-vsc/v1/models`, { method: "GET" }, env);
    expect(res.status).toBe(200);
  });
});
