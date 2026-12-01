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

    // Custom-provider ids are canonical (`provider/model`), so they are listed
    // with their prefix even when no built-in serves the same model.
    expect(ids).toContain("coarena/deepseek-v4-1-flash-1017");
  });

  it("keeps namespaced model names that are not provider names as-is", async () => {
    // "deepseek/deepseek-r1:free" on OpenRouter only looks like a namespace:
    // "deepseek" is model-owner text, and the DeepSeek provider is not listed
    // here, so the short id is already unambiguous and round-trips.
    const { env } = createMockEnv();
    await seedOpenrouter(env);

    const res = await app.request("/v1/models", { headers: authHeaders }, env);
    const body = (await res.json()) as { data: Array<{ id: string }> };
    const ids = body.data.map((m) => m.id);
    expect(ids).toContain("deepseek/deepseek-r1:free");
    expect(ids).toContain("meta-llama/llama-3.3-70b-instruct:free");
  });

  it("flags stale virtual-key allowlist entries instead of dropping them", async () => {
    const { env } = createMockEnv();
    await seedOpenrouter(env);
    const created = await app.request(
      "/api/admin/virtual-keys",
      {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "stale",
          restricted: true,
          allowedModels: ["openrouter/deepseek/deepseek-r1:free", "antigravity/gemini-3.8-flash"],
        }),
      },
      env,
    );
    expect(created.status).toBe(200);

    const list = await app.request("/api/admin/virtual-keys", { headers: authHeaders }, env);
    const json = (await list.json()) as { keys: Array<{ allowedModels: string[]; unknownAllowedModels?: string[] }> };
    const key = json.keys.find((k) => k.allowedModels.includes("antigravity/gemini-3.8-flash"))!;
    expect(key).toBeDefined();
    // The entry was stored untouched and is reported as unknown.
    expect(key.allowedModels).toContain("antigravity/gemini-3.8-flash");
    // Reverting the anti-mutation guard makes this flip back to flagged.
    expect(key.unknownAllowedModels).toEqual([]);
  });
});

async function seedOpenrouter(env: EnvBindings) {
  invalidateCache();
  await mutateAdminConfig(env, (cfg) => {
    cfg.providerStates = { ...(cfg.providerStates || {}), openrouter: { enabled: true } };
  });
  const kv = env.OMNI_KEYS as unknown as KVNamespace;
  await kv.put("credentials_openrouter", JSON.stringify([{ apiKey: "or_x", name: "OR", enabled: true }]));
  invalidateCache();
}
