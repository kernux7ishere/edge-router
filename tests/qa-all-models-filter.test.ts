import { beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import { invalidateCache, mutateAdminConfig, setStoredProviderCredentials } from "@/admin/store";
import { resetRouteCaches } from "@/models/routeCache";
import type { EnvBindings } from "@/types/provider";

/**
 * QA-ALL P1-R1: after a built-in Sync, `/v1/models` served the compiled lists
 * to everyone. A restricted virtual key saw models/providers outside its
 * allowlist (and combos vanished). Only the restricted view is filtered.
 */

const MASTER = "master-secret-1234";

function createMockEnv() {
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
    OMNI_CACHE: { get: async () => null, put: async () => {}, delete: async () => {} } as unknown as KVNamespace,
  } as unknown as EnvBindings;
  return { env, data };
}

const KEY = "sk-qa-all-r1";

async function seed(env: EnvBindings, data: Map<string, string>) {
  const frag = (id: string) => JSON.stringify({ id, object: "model", kind: 1 });
  data.set("model:list:all", JSON.stringify([frag("groq-model"), frag("groq/groq-model"), frag("other-model"), frag("other/other-model")]));
  data.set("model:list:chat", data.get("model:list:all")!);
  data.set("model:synced", "1");
  await mutateAdminConfig(env, (cfg) => {
    cfg.virtualKeys[KEY] = {
      id: KEY,
      name: "r1",
      createdAt: new Date().toISOString(),
      restricted: true,
      allowedModels: ["groq/groq-model"],
      totalRequests: 0,
      enabled: true,
    };
    cfg.providerStates = { ...(cfg.providerStates || {}), groq: { enabled: true }, other: { enabled: true } };
    cfg.customProviders = {
      ...(cfg.customProviders || {}),
      other: { id: "other", name: "Other", baseUrl: "https://other.test/v1", protocol: "openai", models: [] } as never,
    };
    cfg.combos = {
      "my-fast": { id: "my-fast", name: "Fast", strategy: "priority", targets: [], enabled: true } as never,
      "not-mine": { id: "not-mine", name: "Nope", strategy: "priority", targets: [], enabled: true } as never,
    };
  });
  await setStoredProviderCredentials(env, "groq", [{ apiKey: "g" }]);
  await setStoredProviderCredentials(env, "other", [{ apiKey: "o" }]);
  invalidateCache();
  resetRouteCaches();
}

const ids = (text: string) =>
  (JSON.parse(text) as { data: Array<string | { id: string }> }).data.map((entry) =>
    typeof entry === "string" ? (JSON.parse(entry) as { id: string }).id : entry.id,
  );

beforeEach(() => {
  invalidateCache();
  resetRouteCaches();
});

describe("/v1/models with a restricted key", () => {
  it("hides models and providers outside the allowlist", async () => {
    const { env, data } = createMockEnv();
    await seed(env, data);
    const res = await app.request("/v1/models", { headers: { Authorization: `Bearer ${KEY}` } }, env);
    expect(res.status).toBe(200);
    const list = ids(await res.text());
    expect(list).not.toContain("other-model");
    expect(list).not.toContain("other/other-model");
    expect(list).toContain("groq/groq-model");
  });

  it("only lists combos the key may use", async () => {
    const { env, data } = createMockEnv();
    await seed(env, data);
    await mutateAdminConfig(env, (cfg) => {
      cfg.virtualKeys[KEY].allowedModels = ["groq/groq-model", "my-fast"];
    });
    invalidateCache();
    resetRouteCaches();
    const res = await app.request("/v1/models", { headers: { Authorization: `Bearer ${KEY}` } }, env);
    const list = ids(await res.text());
    expect(list).toContain("my-fast");
    expect(list).not.toContain("not-mine");
  });

  it("leaves the unrestricted master view untouched", async () => {
    const { env, data } = createMockEnv();
    await seed(env, data);
    const res = await app.request("/v1/models", { headers: { Authorization: `Bearer ${MASTER}` } }, env);
    const list = ids(await res.text());
    expect(list).toEqual(expect.arrayContaining(["other-model", "other/other-model", "groq/groq-model"]));
  });
});
