import { beforeEach, describe, expect, it } from "vitest";
import app from "@/index";
import { invalidateCache } from "@/admin/store";
import type { EnvBindings } from "@/types/provider";

function createMockEnv(): { env: EnvBindings; kvStore: Record<string, string> } {
  const kvStore: Record<string, string> = {};
  const env: EnvBindings = {
    AUTH_TOKEN: "master-secret-1234",
    OMNI_KEYS: {
      get: async (key: string) => kvStore[key] ?? null,
      put: async (key: string, value: string) => {
        kvStore[key] = value;
      },
      delete: async (key: string) => {
        delete kvStore[key];
      },
    } as unknown as KVNamespace,
    OMNI_CACHE: {
      get: async () => null,
      put: async () => {},
      delete: async () => {},
    } as unknown as KVNamespace,
    ASSETS: {
      fetch: async () => new Response("<html>SPA</html>", { status: 200, headers: { "Content-Type": "text/html" } }),
    } as unknown as Fetcher,
  };
  return { env, kvStore };
}

const authHeaders = {
  Authorization: "Bearer master-secret-1234",
  "Content-Type": "application/json",
};

describe("Admin API & SPA Assets Routing", () => {
  beforeEach(() => {
    invalidateCache();
  });

  it("creates, updates, and deletes virtual keys with budget fields", async () => {
    const { env } = createMockEnv();

    const createRes = await app.request(
      "/api/admin/virtual-keys",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          name: "CI Runner",
          allowedModels: ["groq/*"],
          rpmLimit: 30,
          dailyBudgetUsd: 2.5,
          monthlyBudgetUsd: 25,
        }),
      },
      env
    );
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as { ok: boolean; key: { id: string; key: string; dailyBudgetUsd: number } };
    expect(created.ok).toBe(true);
    expect(created.key.key).toMatch(/^sk-vr-/);
    expect(created.key.dailyBudgetUsd).toBe(2.5);

    const patchRes = await app.request(
      `/api/admin/virtual-keys/${created.key.id}`,
      {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({ enabled: false, monthlyBudgetUsd: 40 }),
      },
      env
    );
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as { key: { enabled: boolean; monthlyBudgetUsd: number } };
    expect(patched.key.enabled).toBe(false);
    expect(patched.key.monthlyBudgetUsd).toBe(40);

    const delRes = await app.request(
      `/api/admin/virtual-keys/${created.key.id}`,
      { method: "DELETE", headers: authHeaders },
      env
    );
    expect(delRes.status).toBe(200);
  });

  it("deletes provider keys by index without exposing cleartext keys", async () => {
    const { env } = createMockEnv();

    await app.request(
      "/api/admin/providers/groq/keys",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ keys: ["gsk_first_key_1111", "gsk_second_key_2222"] }),
      },
      env
    );

    const delRes = await app.request(
      "/api/admin/providers/groq/keys",
      {
        method: "DELETE",
        headers: authHeaders,
        body: JSON.stringify({ index: 0 }),
      },
      env
    );
    expect(delRes.status).toBe(200);
    const body = (await delRes.json()) as { keyCount: number; keys: string[] };
    expect(body.keyCount).toBe(1);
    expect(body.keys[0]).toBe("gsk_****2222");
  });

  it("preserves stored search API keys when masked values are submitted", async () => {
    const { env } = createMockEnv();

    const saveRes = await app.request(
      "/api/admin/search",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ activeProvider: "tavily", tavilyApiKey: "tvly-real-secret-9876" }),
      },
      env
    );
    expect(saveRes.status).toBe(200);
    const saved = (await saveRes.json()) as { searchConfig: { tavilyApiKey: string } };
    expect(saved.searchConfig.tavilyApiKey).toBe("tvly****9876");

    const updateRes = await app.request(
      "/api/admin/search",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ activeProvider: "auto", tavilyApiKey: "tvly****9876" }),
      },
      env
    );
    expect(updateRes.status).toBe(200);
    const updated = (await updateRes.json()) as { searchConfig: { tavilyApiKey: string } };
    expect(updated.searchConfig.tavilyApiKey).toBe("tvly****9876");
  });

  it("toggles individual models and serves SPA assets on non-API routes", async () => {
    const { env } = createMockEnv();

    const toggleRes = await app.request(
      "/api/admin/models/toggle",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ provider: "groq", model: "llama-3.3-70b-versatile", enabled: false }),
      },
      env
    );
    expect(toggleRes.status).toBe(200);
    const toggleJson = (await toggleRes.json()) as { enabled: boolean };
    expect(toggleJson.enabled).toBe(false);

    const spaRes = await app.request("/providers", {}, env);
    expect(spaRes.status).toBe(200);
    expect(await spaRes.text()).toContain("SPA");

    const unknownApiRes = await app.request("/api/nonexistent", {}, env);
    expect(unknownApiRes.status).toBe(404);
  });
});
