import { beforeEach, describe, expect, it } from "vitest";
import app from "@/index";
import { invalidateCache, mutateAdminConfig } from "@/admin/store";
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

const authHeaders = { Authorization: "Bearer master-secret-1234" };

async function seed(env: EnvBindings) {
  invalidateCache();
  await mutateAdminConfig(env, (cfg) => {
    cfg.customProviders = {
      ...(cfg.customProviders || {}),
      coarena: {
        id: "coarena",
        name: "Coarena",
        baseUrl: "https://coarena.ai/api/v1",
        models: ["gpt-6-astra", "deepseek-v4-1-flash-1017"],
        protocol: "openai",
        authType: "bearer",
      } as never,
    };
  });
  // Both providers need a credential to be shown as "configured".
  const kv = env.OMNI_KEYS as unknown as KVNamespace;
  await kv.put("credentials_coarena", JSON.stringify([{ apiKey: "coa_x", name: "C", enabled: true }]));
  await kv.put("credentials_github", JSON.stringify([{ apiKey: "ghp_x", name: "G", enabled: true }]));
  invalidateCache();
}

describe("/v1/models disambiguation", () => {
  beforeEach(() => invalidateCache());

  it("prefixes colliding ids so clients can pick the right provider", async () => {
    const { env } = createMockEnv();
    await seed(env);

    const res = await app.request("/v1/models", { headers: authHeaders }, env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Array<{ id: string }> };
    const ids = body.data.map((m) => m.id);

    // `gpt-6-astra` is served by both Coarena and the built-in github, so every
    // occurrence must carry its provider prefix and the bare id must be gone.
    expect(ids).toContain("coarena/gpt-6-astra");
    expect(ids).toContain("github/gpt-6-astra");
    expect(ids).not.toContain("gpt-6-astra");

    // A model only Coarena serves stays bare.
    expect(ids).toContain("deepseek-v4-1-flash-1017");
  });
});
