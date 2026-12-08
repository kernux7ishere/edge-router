import { beforeEach, describe, expect, it } from "vitest";
import {
  invalidateCache,
  mutateAdminConfig,
  setStoredProviderCredentials,
  getStoredProviderCredentials,
  getAdminConfig,
  type AdminConfig,
} from "@/admin/store";
import { listAllAvailableModels } from "@/config/modelRegistry";
import { getProviderCredentials, __resetKeyPoolStateForTests } from "@/routing/keyPool";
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
  };
  return { env, kvStore };
}

/**
 * The model catalog and default combos are memoized. These tests guard that the
 * memoization never serves stale data after a config change.
 */
describe("model catalog memoization", () => {
  beforeEach(() => {
    invalidateCache();
    __resetKeyPoolStateForTests();
  });

  it("reflects newly enabled/disabled providers", () => {
    const base = { providerStates: {}, customModels: {}, modelStates: {}, removedModels: {}, customProviders: {} } as unknown as AdminConfig;
    const before = listAllAvailableModels(base);
    expect(before.some((m) => m.providerId === "deepseek")).toBe(true);

    const disabled = { ...base, providerStates: { deepseek: { enabled: false } } } as unknown as AdminConfig;
    const after = listAllAvailableModels(disabled);
    expect(after.some((m) => m.providerId === "deepseek")).toBe(false);
    // Original config still intact.
    expect(listAllAvailableModels(base).some((m) => m.providerId === "deepseek")).toBe(true);
  });

  it("reflects removed models and custom models", () => {
    const base = { providerStates: {}, customModels: {}, modelStates: {}, removedModels: {}, customProviders: {} } as unknown as AdminConfig;
    const withCustom = { ...base, customModels: { gemini: ["gemini-custom-zzz"] } } as unknown as AdminConfig;
    expect(listAllAvailableModels(withCustom).some((m) => m.modelId === "gemini-custom-zzz")).toBe(true);
    expect(listAllAvailableModels(base).some((m) => m.modelId === "gemini-custom-zzz")).toBe(false);
  });

  it("mergeCombos-equivalent read returns only user-saved combos (no defaults)", async () => {
    const { env } = createMockEnv();
    invalidateCache();
    const userCombo = {
      id: "my-combo",
      name: "My Combo",
      strategy: "priority" as const,
      targets: [{ provider: "gemini", model: "gemini-3.8-flash", priority: 1 }],
      enabled: true,
    };
    await mutateAdminConfig(env, (cfg) => {
      cfg.combos = { "my-combo": userCombo };
    });
    invalidateCache();
    const cfg = await getAdminConfig(env);
    expect(Object.keys(cfg.combos)).toEqual(["my-combo"]);
    expect(cfg.combos["my-combo"]).toMatchObject({ name: "My Combo", enabled: true });
  });
});

describe("getAdminConfig isolation", () => {
  beforeEach(() => {
    invalidateCache();
  });

  it("mutating a fetched config does not corrupt the shared cache", async () => {
    const { env } = createMockEnv();
    await mutateAdminConfig(env, (cfg) => {
      cfg.customProviders = {
        ...cfg.customProviders,
        demo: { id: "demo", name: "Demo", baseUrl: "https://x.test", models: ["m1"] } as never,
      };
      cfg.virtualKeys = {
        ...cfg.virtualKeys,
        "sk-vr-demo": { id: "sk-vr-demo", name: "Demo", allowedModels: ["*"], enabled: true } as never,
      };
    });

    // Simulate a caller that mutates nested objects in place (as admin
    // mutators do). This must not leak into the cached config.
    const first = await getAdminConfig(env);
    first.customProviders.demo.models.push("leaked");
    first.virtualKeys["sk-vr-demo"].enabled = false;

    const second = await getAdminConfig(env);
    expect(second.customProviders.demo.models).toEqual(["m1"]);
    expect(second.virtualKeys["sk-vr-demo"].enabled).toBe(true);
  });
});

describe("credential cache freshness", () => {
  beforeEach(() => {
    invalidateCache();
    __resetKeyPoolStateForTests();
  });

  it("drops cached credentials when keys are written", async () => {
    const { env } = createMockEnv();
    await setStoredProviderCredentials(env, "groq", [{ apiKey: "gsk_first" }]);
    const first = await getProviderCredentials(env, "groq");
    expect(first.map((c) => c.apiKey)).toContain("gsk_first");

    // Writing new keys must invalidate the short-TTL cache immediately.
    await setStoredProviderCredentials(env, "groq", [{ apiKey: "gsk_second" }]);
    const second = await getProviderCredentials(env, "groq");
    expect(second.map((c) => c.apiKey)).toContain("gsk_second");
    expect(second.map((c) => c.apiKey)).not.toContain("gsk_first");
  });

  it("keeps caches isolated per env (bindings)", async () => {
    const a = createMockEnv();
    const b = createMockEnv();
    await setStoredProviderCredentials(a.env, "groq", [{ apiKey: "gsk_envA" }]);
    await setStoredProviderCredentials(b.env, "groq", [{ apiKey: "gsk_envB" }]);

    expect((await getProviderCredentials(a.env, "groq")).map((c) => c.apiKey)).toContain("gsk_envA");
    expect((await getProviderCredentials(b.env, "groq")).map((c) => c.apiKey)).toContain("gsk_envB");
    expect((await getProviderCredentials(a.env, "groq")).map((c) => c.apiKey)).not.toContain("gsk_envB");
  });

  it("getStoredProviderCredentials still reads through after mutation", async () => {
    const { env } = createMockEnv();
    await setStoredProviderCredentials(env, "gemini", [{ apiKey: "AIzaOne" }]);
    expect((await getStoredProviderCredentials(env, "gemini")).map((c) => c.apiKey)).toEqual(["AIzaOne"]);
    await mutateAdminConfig(env, (cfg) => {
      cfg.providerStates = { ...cfg.providerStates, gemini: { enabled: true } };
    });
    expect((await getStoredProviderCredentials(env, "gemini")).map((c) => c.apiKey)).toEqual(["AIzaOne"]);
  });
});
