import { beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import {
  __cooldownKeysForTests,
  __resetKeyPoolStateForTests,
  invalidateCredentialCache,
  markKeyModelUnavailable,
  markKeyRateLimited,
  selectCredentialForAttempt,
} from "@/routing/keyPool";
import {
  invalidateCache,
  mutateAdminConfig,
  setStoredProviderCredentials,
  updateProviderCredential,
} from "@/admin/store";
import type { EnvBindings } from "@/types/provider";

/**
 * Cooldown hygiene: a credential that is fixed or re-enabled must be usable
 * immediately, and a model-disabled block must not outlive 15 minutes.
 */

interface MockEnv {
  env: EnvBindings;
  keys: Map<string, string>;
  cache: Map<string, string>;
  keyGets: string[][];
}

function createMockEnv(): MockEnv {
  const keys = new Map<string, string>();
  const cache = new Map<string, string>();
  const keyGets: string[][] = [];
  const env = {
    AUTH_TOKEN: "master-secret-1234",
    OMNI_KEYS: {
      get: async (key: string | string[]) => {
        if (Array.isArray(key)) {
          keyGets.push(key);
          return new Map(key.map((k) => [k, keys.get(k) ?? null]));
        }
        return keys.get(key) ?? null;
      },
      put: async (key: string, value: string) => {
        keys.set(key, value);
      },
      delete: async (key: string) => {
        keys.delete(key);
      },
    } as unknown as KVNamespace,
    OMNI_CACHE: {
      get: async (key: string) => cache.get(key) ?? null,
      put: async (key: string, value: string) => {
        cache.set(key, value);
      },
      delete: async (key: string) => {
        cache.delete(key);
      },
    } as unknown as KVNamespace,
  } as unknown as EnvBindings;
  return { env, keys, cache, keyGets };
}

const auth = { Authorization: "Bearer master-secret-1234", "Content-Type": "application/json" };

beforeEach(() => {
  invalidateCache();
  __resetKeyPoolStateForTests();
  vi.useRealTimers();
});

describe("key pool reset isolation", () => {
  it("reset drops tracked stores so no other test's KV is hit", async () => {
    const { env, cache } = createMockEnv();
    await markKeyRateLimited(env, "k_old", 600);
    __resetKeyPoolStateForTests();
    await setStoredProviderCredentials(env, "groq", [{ apiKey: "k_new" }]);
    await vi.waitFor(() => expect(cache.size).toBe(0));
  });
});

describe("key cooldowns are cleared when credentials change", () => {
  it("re-enabling a cooled-down key makes it selectable again immediately", async () => {
    const { env, cache } = createMockEnv();
    await setStoredProviderCredentials(env, "groq", [{ apiKey: "k_fixed" }]);
    await markKeyRateLimited(env, "k_fixed", 3600);
    const fixedKeys = await __cooldownKeysForTests("k_fixed");
    // P2: the KV key carries a SHA-256 digest, never the raw API key.
    expect(cache.has(fixedKeys.cooldownKey)).toBe(true);
    expect(Array.from(cache.keys()).some((key) => key.includes("k_fixed"))).toBe(false);
    expect(await selectCredentialForAttempt(env, "groq", "m", new Set())).toBeNull();

    const updated = await updateProviderCredential(env, "groq", { index: 0 }, { enabled: true });
    expect(updated).not.toBeNull();
    // The KV deletions run asynchronously from the change hook.
    await vi.waitFor(() => expect(cache.has(fixedKeys.cooldownKey)).toBe(false));
    const picked = await selectCredentialForAttempt(env, "groq", "m", new Set());
    expect(picked?.apiKey).toBe("k_fixed");
  });

  it("deletes the model blocks of the affected key too", async () => {
    const { env, cache } = createMockEnv();
    await setStoredProviderCredentials(env, "groq", [{ apiKey: "k_model" }]);
    await markKeyModelUnavailable(env, "k_model", "llama", 600);
    await markKeyRateLimited(env, "k_model", 600);
    const modelKeysFor = await __cooldownKeysForTests("k_model", "llama");
    expect(cache.has(modelKeysFor.cooldownKey)).toBe(true);
    expect(cache.has(modelKeysFor.modelKey!)).toBe(true);
    const modelKeys = Array.from(cache.keys()).filter((k) => k.startsWith("cooldown_model:"));
    expect(modelKeys).toHaveLength(1);

    await updateProviderCredential(env, "groq", { index: 0 }, { enabled: true });
    await vi.waitFor(() => expect(cache.has(modelKeysFor.cooldownKey)).toBe(false));
    expect(cache.has(modelKeysFor.modelKey!)).toBe(false);
    expect(Array.from(cache.keys()).filter((k) => k.startsWith("cooldown_model:"))).toHaveLength(0);
    expect(await selectCredentialForAttempt(env, "groq", "llama", new Set())).not.toBeNull();
  });

  it("caps model-unavailable blocks at 15 minutes", async () => {
    const { env, cache } = createMockEnv();
    const now = Date.now();
    await markKeyModelUnavailable(env, "k_cap", "m", 3600);
    const [key] = Array.from(cache.keys()).filter((k) => k.startsWith("cooldown_model:"));
    const expiry = parseInt(cache.get(key)!, 10);
    expect(expiry - now).toBeLessThanOrEqual(15 * 60 * 1000 + 1000);
    expect(expiry - now).toBeGreaterThan(14 * 60 * 1000);
  });
});

describe("/v1/models batched credential lookup", () => {
  it("reads credentials in one batch (plus the legacy fallback) and filters unusable providers", async () => {
    const { env, keys, keyGets } = createMockEnv();
    // Two usable custom providers and one with every key disabled.
    await mutateAdminConfig(env, (cfg) => {
      const cp = (id: string) => ({
        id,
        name: id,
        baseUrl: `https://${id}.test/v1`,
        protocol: "openai" as const,
        apiKeys: [],
        models: ["m"],
        freeTier: false,
        costPerMillionInput: 0,
        costPerMillionOutput: 0,
        supportsStreaming: true,
        supportsTools: false,
        supportsVision: false,
      });
      cfg.customProviders = { ...(cfg.customProviders || {}), cpA: cp("cpA"), cpB: cp("cpB"), cpDead: cp("cpDead") };
    });
    await setStoredProviderCredentials(env, "cpA", [{ apiKey: "a" }]);
    await setStoredProviderCredentials(env, "cpB", [{ apiKey: "b" }]);
    await setStoredProviderCredentials(env, "cpDead", [{ apiKey: "d", enabled: false }]);
    // A provider that only has the legacy `keys_` value.
    keys.set("keys_cpLegacy", "legacy-key");
    await mutateAdminConfig(env, (cfg) => {
      cfg.customProviders!.cpLegacy = {
        ...cfg.customProviders!.cpA,
        id: "cpLegacy",
        name: "cpLegacy",
        models: ["m"],
      };
    });

    invalidateCache();
    __resetKeyPoolStateForTests();
    keyGets.length = 0;
    const res = await app.request("/v1/models", { headers: auth }, env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Array<{ id: string }> };
    const ids = body.data.map((m) => m.id);
    expect(ids).toContain("cpA/m");
    expect(ids).toContain("cpB/m");
    expect(ids).toContain("cpLegacy/m");
    expect(ids.some((id) => id.startsWith("cpDead/"))).toBe(false);

    // The `credentials_` batch happened once, not once per provider.
    const credentialBatches = keyGets.filter((batch) => batch.every((k) => k.startsWith("credentials_")));
    expect(credentialBatches).toHaveLength(1);
    expect(credentialBatches[0].length).toBeGreaterThan(1);
    const legacyBatches = keyGets.filter((batch) => batch.some((k) => k.startsWith("keys_")));
    expect(legacyBatches).toHaveLength(1);
    // Only ids that had no `credentials_` value were re-read.
    expect(legacyBatches[0]).toContain("keys_cpLegacy");
    expect(legacyBatches[0]).not.toContain("keys_cpA");

    // Warm cache: a second request costs no per-provider reads at all.
    invalidateCache();
    const firstCount = keyGets.length;
    const again = await app.request("/v1/models", { headers: auth }, env);
    expect(again.status).toBe(200);
    expect(keyGets.length - firstCount).toBeLessThanOrEqual(2);
  });
});
