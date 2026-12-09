import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import { getAdminConfig, invalidateCache, mutateAdminConfig } from "@/admin/store";
import type { EnvBindings } from "@/types/provider";

/**
 * Live: `DELETE /api/admin/virtual-keys/:id` returned 200 but the key kept
 * being listed for minutes and (worse) kept working — `admin:config` is one
 * large value whose new copy reaches a colo late. Revocation is now recorded in
 * its own small KV entry that every keyed request checks, so a deleted key
 * fails closed even while the config document is still stale.
 */

const MASTER = "master-revoke-1234";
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
      get: async () => null,
      put: async () => {},
      delete: async () => {},
      list: async () => ({ keys: [], list_complete: true, cursor: undefined }),
    } as unknown as KVNamespace,
  } as unknown as EnvBindings;
  return { env, data };
}

async function createKey(env: EnvBindings, name: string) {
  const res = await app.request(
    "/api/admin/virtual-keys",
    { method: "POST", headers: auth, body: JSON.stringify({ name, restricted: false, allowedModels: ["*"] }) },
    env,
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as any).key.id as string;
}

describe("virtual-key revocation", () => {
  it("a deleted key stops working immediately, even with a stale config copy", async () => {
    const { env, data } = mockEnv();
    const key = await createKey(env, "revoked");
    // The key resolves before the delete.
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ choices: [] }), { headers: { "Content-Type": "application/json" } }));
    const before = await app.request(
      "/v1/chat/completions",
      { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify({ model: "groq/x", messages: [] }) },
      env,
    );
    expect(before.status).not.toBe(401);

    const del = await app.request(`/api/admin/virtual-keys/${key}`, { method: "DELETE", headers: auth }, env);
    expect(del.status).toBe(200);
    const body = (await del.json()) as any;
    expect(body.revoked).toBe(true);
    expect(body.listed).toBe(false);

    // Simulate the stale document every other colo may still serve: put the
    // old config back with the key inside.
    const raw = JSON.parse(data.get("admin:config")!);
    raw.virtualKeys[key] = { id: key, name: "revoked", restricted: false, allowedModels: ["*"], enabled: true, createdAt: raw.virtualKeys[key]?.createdAt };
    data.set("admin:config", JSON.stringify(raw));
    invalidateCache();

    const after = await app.request(
      "/v1/chat/completions",
      { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify({ model: "groq/x", messages: [] }) },
      env,
    );
    expect(after.status).toBe(401);
    expect(((await after.json()) as any).error.code).toBe("key_revoked");
  });

  it("the delete answer reports the effective state", async () => {
    const { env } = mockEnv();
    const key = await createKey(env, "gone");
    const del = await app.request(`/api/admin/virtual-keys/${key}`, { method: "DELETE", headers: auth }, env);
    const body = (await del.json()) as any;
    expect(body).toMatchObject({ ok: true, id: key, revoked: true, listed: false });
    const listed = (await (await app.request("/api/admin/virtual-keys", { headers: auth }, env)).json()) as any;
    expect(listed.keys.map((k: any) => k.id)).not.toContain(key);
  });

  it("another key is untouched", async () => {
    const { env } = mockEnv();
    const revoked = await createKey(env, "a");
    const kept = await createKey(env, "b");
    await app.request(`/api/admin/virtual-keys/${revoked}`, { method: "DELETE", headers: auth }, env);
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ choices: [] }), { headers: { "Content-Type": "application/json" } }));
    const res = await app.request(
      "/v1/chat/completions",
      { method: "POST", headers: { Authorization: `Bearer ${kept}`, "Content-Type": "application/json" }, body: JSON.stringify({ model: "groq/x", messages: [] }) },
      env,
    );
    expect(res.status).not.toBe(401);
    void getAdminConfig;
    void mutateAdminConfig;
  });
});
