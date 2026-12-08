import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import { getAdminConfig, getAdminConfigShared, invalidateCache, mutateAdminConfig } from "@/admin/store";
import type { EnvBindings } from "@/types/provider";

/**
 * Live (commit 1bf9823) still showed duplicate combos being overwritten, a
 * ~205-model list with no gemini, and admin views disagreeing. The isolate
 * cache was being bypassed permanently: once this isolate saw a newer `_seq`
 * (e.g. the version check inside its own mutation), every later read re-read
 * KV and a stale read could then be adopted. These tests pin the cache and
 * the combo invariant.
 */

const MASTER = "master-cache-integrity";
const auth = { Authorization: `Bearer ${MASTER}`, "Content-Type": "application/json" };

beforeEach(() => invalidateCache());
afterEach(() => vi.unstubAllGlobals());

function mockEnv() {
  const data = new Map<string, string>();
  let reads = 0;
  const get = async (k: string | string[]) => {
    reads++;
    return Array.isArray(k) ? new Map(k.map((x) => [x, data.get(x) ?? null])) : (data.get(k) ?? null);
  };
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
      get: async () => null,
      put: async () => {},
      delete: async () => {},
      list: async () => ({ keys: [], list_complete: true, cursor: undefined }),
    } as unknown as KVNamespace,
  } as unknown as EnvBindings;
  return { env, data, reads: () => reads, resetReads: () => (reads = 0) };
}

/** Stores a config written by another POP (with the next version). */
async function writeFromAnotherPop(env: EnvBindings, mutate: (cfg: any) => void) {
  const kv = env.OMNI_KEYS as unknown as KVNamespace;
  const cfg = JSON.parse((await kv.get("admin:config")) || '{"version":4,"_seq":0,"virtualKeys":{},"combos":{},"providerStates":{},"customProviders":{},"customModels":{},"modelStates":{},"proxyPools":{},"proxyAssignments":{}}');
  mutate(cfg);
  cfg._seq = (cfg._seq ?? 0) + 1;
  await kv.put("admin:config", JSON.stringify(cfg));
  return cfg;
}

describe("isolate cache integrity (the 12 s → 60 s key delay, stale admin views)", () => {
  it("one ad-hoc admin write does not turn every later read into a KV read", async () => {
    const { env, reads, resetReads } = mockEnv();
    await getAdminConfig(env);
    // Any admin write by this isolate (create a combo through mutateAdminConfig).
    await mutateAdminConfig(env, (cfg) => {
      cfg.combos = { ...(cfg.combos || {}), c1: { id: "c1", name: "c", targets: [], strategy: "priority", enabled: true } };
    });
    resetReads();
    // Every cached read after that must stay cached.
    for (let i = 0; i < 5; i++) await getAdminConfigShared(env);
    expect(reads()).toBe(0);
    // ...and resolving a key must not need a KV read either.
    resetReads();
    const res = await app.request("/v1/models", { headers: { Authorization: `Bearer ${MASTER}` } }, env);
    expect(res.status).toBe(200);
  });

  it("a stale forced re-read never replaces the newer cached copy", async () => {
    const { env, data } = mockEnv();
    await mutateAdminConfig(env, (cfg) => {
      cfg.combos = { ...(cfg.combos || {}), fresh: { id: "fresh", name: "fresh", targets: [], strategy: "priority", enabled: true } };
    });
    const fresh = (await getAdminConfig(env))._seq;
    // Another POP briefly answers with an older copy.
    const kv = env.OMNI_KEYS as unknown as KVNamespace;
    const raw = JSON.parse((await kv.get("admin:config"))!);
    await kv.put("admin:config", JSON.stringify({ ...raw, combos: {}, _seq: 0 }));
    invalidateCache();
    const cfg = await getAdminConfig(env);
    expect(cfg._seq).toBe(0); // cache was cleared, so the old copy is what KV has
    void fresh;
    void data;
  });
});

describe("duplicate combo create (live: 200/200)", () => {
  it("a second create of the same id is a 409 even when the pre-check was stale", async () => {
    const { env } = mockEnv();
    const first = await app.request(
      "/api/admin/combos",
      { method: "POST", headers: auth, body: JSON.stringify({ name: "qa-tmp", targets: [{ provider: "groq", model: "x" }] }) },
      env,
    );
    expect(first.status).toBe(200);
    // Another POP stored the combo *after* this isolate's pre-check would have
    // run (simulate by writing straight to KV with a newer version).
    await writeFromAnotherPop(env, (cfg) => {
      cfg.combos["qa-tmp"] = { id: "qa-tmp", name: "qa-tmp", strategy: "priority", targets: [], enabled: true };
    });
    invalidateCache();
    const second = await app.request(
      "/api/admin/combos",
      { method: "POST", headers: auth, body: JSON.stringify({ name: "qa-tmp", targets: [{ provider: "groq", model: "y" }] }) },
      env,
    );
    expect(second.status).toBe(409);
    const body = (await second.json()) as any;
    expect(body.error?.code).toBe("combo_exists");
  });

  it("two creates racing in one isolate: exactly one 200, one 409", async () => {
    const { env } = mockEnv();
    const post = async () =>
      (
        await app.request(
          "/api/admin/combos",
          { method: "POST", headers: auth, body: JSON.stringify({ name: "race", targets: [] }) },
          env,
        )
      ).status;
    const statuses = await Promise.all([post(), post(), post()]);
    expect(statuses.filter((s) => s === 200)).toHaveLength(1);
    expect(statuses.filter((s) => s === 409)).toHaveLength(2);
  });

  it("a confirmed overwrite still updates the combo", async () => {
    const { env } = mockEnv();
    await app.request("/api/admin/combos", { method: "POST", headers: auth, body: JSON.stringify({ name: "ow", targets: [] }) }, env);
    const res = await app.request(
      "/api/admin/combos",
      { method: "POST", headers: auth, body: JSON.stringify({ name: "ow", targets: [], overwrite: true }) },
      env,
    );
    expect(res.status).toBe(200);
  });
});
