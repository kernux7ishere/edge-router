import { beforeEach, describe, expect, it } from "vitest";
import {
  __resetKeyPoolStateForTests,
  getProviderCredentials,
  selectCredentialForAttempt,
} from "@/routing/keyPool";
import { invalidateCache, setStoredProviderCredentials } from "@/admin/store";
import type { EnvBindings } from "@/types/provider";

function createMockEnv(): { env: EnvBindings; kvStore: Record<string, string>; gets: () => number } {
  const kvStore: Record<string, string> = {};
  let gets = 0;
  const env: EnvBindings = {
    AUTH_TOKEN: "master-secret-1234",
    OMNI_KEYS: {
      get: async (key: string) => {
        gets++;
        return kvStore[key] ?? null;
      },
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
  } as EnvBindings;
  return { env, kvStore, gets: () => gets };
}

// Write raw credentials straight to KV so explicit equal priorities survive
// (setStoredProviderCredentials renormalises priorities to be contiguous).
function seedTiers(kvStore: Record<string, string>) {
  kvStore["credentials_groq"] = JSON.stringify([
    { id: "a", apiKey: "k_high_1", priority: 1, enabled: true },
    { id: "b", apiKey: "k_high_2", priority: 1, enabled: true },
    { id: "c", apiKey: "k_low", priority: 2, enabled: true },
  ]);
}

describe("key rotation strategies", () => {
  beforeEach(() => {
    invalidateCache();
    __resetKeyPoolStateForTests();
  });

  it("priority exhausts the highest tier first (round-robin within tier)", async () => {
    const { env, kvStore } = createMockEnv();
    seedTiers(kvStore);
    const pick = async () =>
      (await selectCredentialForAttempt(env, "groq", "m", new Set(), "priority"))!.apiKey;
    const first = await pick();
    const second = await pick();
    expect(new Set([first, second])).toEqual(new Set(["k_high_1", "k_high_2"]));
    const third = await selectCredentialForAttempt(
      env,
      "groq",
      "m",
      new Set([first, second]),
      "priority",
    );
    expect(third!.apiKey).toBe("k_low");
  });

  it("round-robin visits every key including lower priority tiers", async () => {
    const { env, kvStore } = createMockEnv();
    seedTiers(kvStore);
    const seen = new Set<string>();
    for (let i = 0; i < 3; i++) {
      const c = await selectCredentialForAttempt(env, "groq", "m", new Set(), "round-robin");
      seen.add(c!.apiKey);
    }
    expect(seen).toEqual(new Set(["k_high_1", "k_high_2", "k_low"]));
  });

  it("least-used spreads picks across keys", async () => {
    const { env } = createMockEnv();
    await setStoredProviderCredentials(env, "groq", [{ apiKey: "a" }, { apiKey: "b" }]);
    const picks = new Set<string>();
    for (let i = 0; i < 2; i++) {
      picks.add((await selectCredentialForAttempt(env, "groq", "m", new Set(), "least-used"))!.apiKey);
    }
    expect(picks).toEqual(new Set(["a", "b"]));
  });

  it("random returns one of the enabled keys", async () => {
    const { env, kvStore } = createMockEnv();
    seedTiers(kvStore);
    const c = await selectCredentialForAttempt(env, "groq", "m", new Set(), "random");
    expect(["k_high_1", "k_high_2", "k_low"]).toContain(c!.apiKey);
  });
});

describe("credential read caching", () => {
  beforeEach(() => {
    invalidateCache();
    __resetKeyPoolStateForTests();
  });

  it("avoids repeated KV reads for the same provider", async () => {
    const { env, gets } = createMockEnv();
    await setStoredProviderCredentials(env, "groq", [{ apiKey: "k1" }]);
    __resetKeyPoolStateForTests();
    const before = gets();
    for (let i = 0; i < 5; i++) await getProviderCredentials(env, "groq");
    expect(gets() - before).toBeLessThanOrEqual(2);
  });

  it("invalidates the cache when keys change", async () => {
    const { env } = createMockEnv();
    await setStoredProviderCredentials(env, "groq", [{ apiKey: "old" }]);
    expect((await getProviderCredentials(env, "groq")).map((c) => c.apiKey)).toContain("old");
    await setStoredProviderCredentials(env, "groq", [{ apiKey: "new" }]);
    expect((await getProviderCredentials(env, "groq")).map((c) => c.apiKey)).toContain("new");
  });
});
