import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import { getAdminConfig, invalidateCache, mutateAdminConfig } from "@/admin/store";
import type { EnvBindings } from "@/types/provider";

/**
 * P2-23: admin reads disagreed between endpoints (`/proxy-pools` showed no
 * pools while `/config` had one) and a deleted assignment came back — the
 * isolate cache plus a mutation that returned a cached copy. A mutation must
 * answer the copy it actually wrote, and that copy must be what every other
 * endpoint reads right after.
 */

const MASTER = "master-admin-read-your-writes";
const auth = { Authorization: `Bearer ${MASTER}`, "Content-Type": "application/json" };

beforeEach(() => invalidateCache());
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

describe("P2-23: admin read-your-writes", () => {
  it("a mutation result carries the change (not the stale cached copy)", async () => {
    const { env } = mockEnv();
    await getAdminConfig(env); // prime the cache with the empty default
    const saved = await mutateAdminConfig(env, (cfg) => {
      cfg.proxyPools = {
        p1: { id: "p1", name: "pool", entries: [], enabled: true },
      };
    });
    expect(saved.proxyPools?.p1).toBeDefined();
    expect((await getAdminConfig(env)).proxyPools?.p1).toBeDefined();
  });

  it("a pool created by one call is visible to every endpoint immediately", async () => {
    const { env } = mockEnv();
    const created = await app.request(
      "/api/admin/proxy-pools",
      { method: "POST", headers: auth, body: JSON.stringify({ name: "a", entries: [], relayUrl: "" }) },
      env,
    );
    expect(created.status).toBe(200);
    const body = (await created.json()) as any;
    // The create response itself must already describe the pool (a follow-up
    // GET issued right away must agree).
    expect(body.pool?.id).toBeTruthy();
    const listed = (await (await app.request("/api/admin/proxy-pools", { headers: auth }, env)).json()) as any;
    const config = (await (await app.request("/api/admin/config", { headers: auth }, env)).json()) as any;
    expect(listed.pools.map((p: any) => p.id)).toContain(body.pool.id);
    expect(config.proxyPools.map((p: any) => p.id)).toContain(body.pool.id);
  });

  it("unassigning a provider does not come back", async () => {
    const { env } = mockEnv();
    await mutateAdminConfig(env, (cfg) => {
      cfg.proxyPools = { p1: { id: "p1", name: "pool", entries: [{ id: "e1", url: "http://127.0.0.1:1", enabled: true }], enabled: true } };
      cfg.proxyAssignments = { groq: { poolId: "p1", strategy: "round-robin" } };
    });
    const cleared = await app.request(
      "/api/admin/providers/groq/proxy-assignment",
      { method: "POST", headers: auth, body: JSON.stringify({ poolId: "none", strategy: "round-robin" }) },
      env,
    );
    expect(cleared.status).toBe(200);
    const listed = (await (await app.request("/api/admin/proxy-pools", { headers: auth }, env)).json()) as any;
    const config = (await (await app.request("/api/admin/config", { headers: auth }, env)).json()) as any;
    expect(listed.assignments?.groq).toBeUndefined();
    expect(config.proxyAssignments?.groq).toBeUndefined();
  });
});
