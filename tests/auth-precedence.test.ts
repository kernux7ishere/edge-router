import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import {
  getAdminConfig,
  invalidateCache,
  setStoredProviderCredentials,
  type AdminConfig,
  type ComboConfig,
  type VirtualApiKey,
} from "@/admin/store";
import { resolveCandidates } from "@/routing/cascade";
import type { EnvBindings } from "@/types/provider";

interface MockKvOptions {
  authToken?: string;
  virtualKeys?: Record<string, VirtualApiKey>;
  combos?: Record<string, ComboConfig>;
}

function createTestEnv(
  kvOptions: MockKvOptions | null,
  envAuthToken?: string
): { env: EnvBindings; kvStore: Record<string, string> } {
  const kvStore: Record<string, string> = {};

  if (kvOptions !== null) {
    const initialConfig: Partial<AdminConfig> = {
      version: 4,
      _seq: 1,
      providerStates: {},
      customProviders: {},
      modelStates: {},
      customModels: {},
      removedModels: {},
      searchConfig: { activeProvider: "auto" },
      virtualKeys: kvOptions.virtualKeys ?? {},
      combos: kvOptions.combos ?? {},
      ...(kvOptions.authToken !== undefined ? { authToken: kvOptions.authToken } : {}),
    };
    kvStore["admin:config"] = JSON.stringify(initialConfig);
  }

  const env: EnvBindings = {
    ...(envAuthToken !== undefined ? { AUTH_TOKEN: envAuthToken } : {}),
    OMNI_KEYS: {
      get: async (key: string | string[]) =>
        Array.isArray(key) ? new Map(key.map((name) => [name, kvStore[name] ?? null])) : (kvStore[key] ?? null),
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
 * Dummy credentials for the providers these tests list. A provider whose
 * credentials are all disabled (or missing) is not routable, so /v1/models
 * hides its models; the tests must configure a credential first.
 */
async function withCredentials(env: EnvBindings): Promise<void> {
  await setStoredProviderCredentials(env, "gemini", [{ apiKey: "AIzaListingOnly1" }]);
  await setStoredProviderCredentials(env, "deepseek", [{ apiKey: "sk-listing-only-2" }]);
  await setStoredProviderCredentials(env, "antigravity", [
    {
      apiKey: JSON.stringify({
        refreshToken: "listing-only",
        accessToken: "at",
        email: "listing@example.com",
      }),
    },
  ]);
  invalidateCache();
}

const ACTIVE_VIRTUAL_KEY: VirtualApiKey = {
  id: "sk-vr-testvirtualkey0000000001",
  name: "Test Client Virtual Key",
  createdAt: "2026-09-17T00:00:00.000Z",
  allowedModels: ["*"],
  totalRequests: 0,
  enabled: true,
};

const DISABLED_VIRTUAL_KEY: VirtualApiKey = {
  id: "sk-vr-disabledvirtualkey000002",
  name: "Disabled Virtual Key",
  createdAt: "2026-09-17T00:00:00.000Z",
  allowedModels: ["*"],
  totalRequests: 0,
  enabled: false,
};

describe("Auth Precedence & Fail-Closed Security (KV vs Worker env.AUTH_TOKEN)", () => {
  beforeEach(() => {
    invalidateCache();
  });

  describe("Scenario (a): KV admin:config.authToken populated", () => {
    it("accepts KV authToken and rejects fallback Worker env.AUTH_TOKEN on both /api/admin/* and /v1/*", async () => {
      const { env } = createTestEnv(
        {
          authToken: "kv-master-token-alpha",
          virtualKeys: { [ACTIVE_VIRTUAL_KEY.id]: ACTIVE_VIRTUAL_KEY },
        },
        "worker-env-token-old"
      );

      const adminOk = await app.request(
        "/api/admin/settings/auth-token",
        { headers: { Authorization: "Bearer kv-master-token-alpha" } },
        env
      );
      expect(adminOk.status).toBe(200);
      const adminBody = (await adminOk.json()) as { ok: boolean; hasCustomToken: boolean; preview: string };
      expect(adminBody.ok).toBe(true);
      expect(adminBody.hasCustomToken).toBe(true);
      expect(adminBody.preview).toBe("kv-m****lpha");

      const v1Ok = await app.request(
        "/v1/models",
        { headers: { Authorization: "Bearer kv-master-token-alpha" } },
        env
      );
      expect(v1Ok.status).toBe(200);

      const adminOldRejected = await app.request(
        "/api/admin/settings/auth-token",
        { headers: { Authorization: "Bearer worker-env-token-old" } },
        env
      );
      expect(adminOldRejected.status).toBe(401);

      const v1OldRejected = await app.request(
        "/v1/models",
        { headers: { Authorization: "Bearer worker-env-token-old" } },
        env
      );
      expect(v1OldRejected.status).toBe(401);
    });

    it("works when Worker env.AUTH_TOKEN is completely unset", async () => {
      const { env } = createTestEnv(
        {
          authToken: "kv-only-master-secret",
          virtualKeys: {
            [ACTIVE_VIRTUAL_KEY.id]: ACTIVE_VIRTUAL_KEY,
            [DISABLED_VIRTUAL_KEY.id]: DISABLED_VIRTUAL_KEY,
          },
        },
        undefined
      );

      const adminRes = await app.request(
        "/api/admin/config",
        { headers: { Authorization: "Bearer kv-only-master-secret" } },
        env
      );
      expect(adminRes.status).toBe(200);

      const defaultAdminRes = await app.request(
        "/api/admin/config",
        { headers: { Authorization: "Bearer admin" } },
        env
      );
      expect(defaultAdminRes.status).toBe(401);

      const vkV1Res = await app.request(
        "/v1/models",
        { headers: { Authorization: `Bearer ${ACTIVE_VIRTUAL_KEY.id}` } },
        env
      );
      expect(vkV1Res.status).toBe(200);

      const vkAdminRes = await app.request(
        "/api/admin/config",
        { headers: { Authorization: `Bearer ${ACTIVE_VIRTUAL_KEY.id}` } },
        env
      );
      expect(vkAdminRes.status).toBe(401);

      const disabledVkRes = await app.request(
        "/v1/models",
        { headers: { Authorization: `Bearer ${DISABLED_VIRTUAL_KEY.id}` } },
        env
      );
      expect(disabledVkRes.status).toBe(401);
    });

    it("rotates KV authToken via PUT /api/admin/settings/auth-token and immediately rejects the previous KV token", async () => {
      const { env } = createTestEnv({ authToken: "kv-token-v1-initial" }, "worker-fallback-token");

      const putRes = await app.request(
        "/api/admin/settings/auth-token",
        {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer kv-token-v1-initial",
          },
          body: JSON.stringify({ token: "kv-token-v2-rotated" }),
        },
        env
      );
      expect(putRes.status).toBe(200);

      const oldKvRes = await app.request(
        "/api/admin/settings/auth-token",
        { headers: { Authorization: "Bearer kv-token-v1-initial" } },
        env
      );
      expect(oldKvRes.status).toBe(401);

      const envFallbackRes = await app.request(
        "/api/admin/settings/auth-token",
        { headers: { Authorization: "Bearer worker-fallback-token" } },
        env
      );
      expect(envFallbackRes.status).toBe(401);

      const newKvRes = await app.request(
        "/api/admin/settings/auth-token",
        { headers: { Authorization: "Bearer kv-token-v2-rotated" } },
        env
      );
      expect(newKvRes.status).toBe(200);
    });
  });

  describe("Scenario (b): Only Worker env.AUTH_TOKEN set", () => {
    it("accepts Worker env.AUTH_TOKEN when KV authToken is unset, and enforces virtual key boundaries", async () => {
      const { env } = createTestEnv(
        {
          authToken: undefined,
          virtualKeys: {
            [ACTIVE_VIRTUAL_KEY.id]: ACTIVE_VIRTUAL_KEY,
            [DISABLED_VIRTUAL_KEY.id]: DISABLED_VIRTUAL_KEY,
          },
        },
        "worker-secret-only-999"
      );

      const adminOk = await app.request(
        "/api/admin/settings/auth-token",
        { headers: { Authorization: "Bearer worker-secret-only-999" } },
        env
      );
      expect(adminOk.status).toBe(200);
      const body = (await adminOk.json()) as { hasCustomToken: boolean; preview: string | null };
      expect(body.hasCustomToken).toBe(false);
      expect(body.preview).toBeNull();

      const v1Ok = await app.request(
        "/v1/models",
        { headers: { Authorization: "Bearer worker-secret-only-999" } },
        env
      );
      expect(v1Ok.status).toBe(200);

      const legacyAdmin = await app.request(
        "/api/admin/settings/auth-token",
        { headers: { Authorization: "Bearer admin" } },
        env
      );
      expect(legacyAdmin.status).toBe(401);

      const vkV1 = await app.request(
        "/v1/models",
        { headers: { Authorization: `Bearer ${ACTIVE_VIRTUAL_KEY.id}` } },
        env
      );
      expect(vkV1.status).toBe(200);

      const vkAdmin = await app.request(
        "/api/admin/settings/auth-token",
        { headers: { Authorization: `Bearer ${ACTIVE_VIRTUAL_KEY.id}` } },
        env
      );
      expect(vkAdmin.status).toBe(401);
    });

    it("falls back to Worker env.AUTH_TOKEN after DELETE /api/admin/settings/auth-token", async () => {
      const { env } = createTestEnv({ authToken: "temporary-kv-token" }, "worker-env-fallback-777");

      const delRes = await app.request(
        "/api/admin/settings/auth-token",
        {
          method: "DELETE",
          headers: { Authorization: "Bearer temporary-kv-token" },
        },
        env
      );
      expect(delRes.status).toBe(200);

      const deletedKvCheck = await app.request(
        "/api/admin/settings/auth-token",
        { headers: { Authorization: "Bearer temporary-kv-token" } },
        env
      );
      expect(deletedKvCheck.status).toBe(401);

      const workerFallbackCheck = await app.request(
        "/api/admin/settings/auth-token",
        { headers: { Authorization: "Bearer worker-env-fallback-777" } },
        env
      );
      expect(workerFallbackCheck.status).toBe(200);
    });
  });

  describe("Scenario (c): Neither KV authToken nor Worker env.AUTH_TOKEN configured (Fail-Closed)", () => {
    it("fails closed with 401 on all protected routes when no master token is configured", async () => {
      const { env } = createTestEnv(
        {
          authToken: undefined,
          virtualKeys: { [ACTIVE_VIRTUAL_KEY.id]: ACTIVE_VIRTUAL_KEY },
        },
        undefined
      );

      const noHeaderAdmin = await app.request("/api/admin/config", {}, env);
      expect(noHeaderAdmin.status).toBe(401);

      const noHeaderV1 = await app.request("/v1/models", {}, env);
      expect(noHeaderV1.status).toBe(401);

      const defaultAdmin = await app.request(
        "/api/admin/config",
        { headers: { Authorization: "Bearer admin" } },
        env
      );
      expect(defaultAdmin.status).toBe(401);

      const oauthAuth = await app.request(
        "/api/oauth/antigravity/authorize",
        { headers: { Authorization: "Bearer admin" } },
        env
      );
      expect(oauthAuth.status).toBe(401);

      const vkWhenUnconfigured = await app.request(
        "/v1/models",
        { headers: { Authorization: `Bearer ${ACTIVE_VIRTUAL_KEY.id}` } },
        env
      );
      expect(vkWhenUnconfigured.status).toBe(401);

      const healthRes = await app.request("/health", {}, env);
      expect(healthRes.status).toBe(200);
    });
  });

  describe("Virtual Key Model Visibility (/v1/models) & Access Control (/v1/*)", () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it("filters /v1/models and enforces /v1/chat/completions for a key restricted to gemini/gemini-3.8-flash", async () => {
      const geminiOnlyKey: VirtualApiKey = {
        id: "sk-vr-geminionly000000000001",
        name: "Gemini Flash Only",
        createdAt: "2026-11-28T00:00:00.000Z",
        restricted: true,
        allowedModels: ["gemini/gemini-3.8-flash"],
        totalRequests: 0,
        enabled: true,
      };
      const { env } = createTestEnv(
        {
          authToken: "master-token-123",
          virtualKeys: { [geminiOnlyKey.id]: geminiOnlyKey },
        },
        undefined
      );
      await withCredentials(env);

      const modelsRes = await app.request(
        "/v1/models",
        { headers: { Authorization: `Bearer ${geminiOnlyKey.id}` } },
        env
      );
      expect(modelsRes.status).toBe(200);
      const modelsJson = (await modelsRes.json()) as {
        data: Array<{ id: string; owned_by: string }>;
      };
      expect(modelsJson.data).toHaveLength(1);
      expect(modelsJson.data[0].id).toBe("gemini-3.8-flash");
      expect(modelsJson.data[0].owned_by).toBe("Google Gemini (AI Studio)");

      const forbiddenOther = await app.request(
        "/v1/chat/completions",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${geminiOnlyKey.id}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: "gpt-4o",
            messages: [{ role: "user", content: "hi" }],
          }),
        },
        env
      );
      expect(forbiddenOther.status).toBe(403);

      const forbiddenAgy = await app.request(
        "/v1/chat/completions",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${geminiOnlyKey.id}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: "antigravity/gemini-3.8-flash",
            messages: [{ role: "user", content: "hi" }],
          }),
        },
        env
      );
      expect(forbiddenAgy.status).toBe(403);

      const forbiddenCombo = await app.request(
        "/v1/chat/completions",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${geminiOnlyKey.id}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: "removed-combo",
            messages: [{ role: "user", content: "hi" }],
          }),
        },
        env
      );
      expect(forbiddenCombo.status).toBe(403);

      // Unprefixed allowed model passes access control and routes to Gemini
      const calledUrls: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          calledUrls.push(String(url));
          return new Response(
            JSON.stringify({
              candidates: [{ content: { parts: [{ text: "OK" }] }, finishReason: "STOP" }],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        })
      );
      const allowedUnprefixed = await app.request(
        "/v1/chat/completions",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${geminiOnlyKey.id}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: "gemini-3.8-flash",
            messages: [{ role: "user", content: "hi" }],
          }),
        },
        { ...env, GEMINI_API_KEYS: "AIzaTestKey123" }
      );
      expect(allowedUnprefixed.status).toBe(200);
      expect(calledUrls[0]).toContain("generativelanguage.googleapis.com");
    });

    it("filters /v1/models by provider wildcard and prevents namespace leakage (deepseek/* vs groq)", async () => {
      const openaiWildcardKey: VirtualApiKey = {
        id: "sk-vr-deepseekwildcard00000002",
        name: "OpenAI Wildcard",
        createdAt: "2026-11-28T00:00:00.000Z",
        restricted: true,
        allowedModels: ["deepseek/*"],
        totalRequests: 0,
        enabled: true,
      };
      const { env } = createTestEnv(
        {
          authToken: "master-token-123",
          virtualKeys: { [openaiWildcardKey.id]: openaiWildcardKey },
        },
        undefined
      );
      await withCredentials(env);

      const modelsRes = await app.request(
        "/v1/models",
        { headers: { Authorization: `Bearer ${openaiWildcardKey.id}` } },
        env
      );
      expect(modelsRes.status).toBe(200);
      const modelsJson = (await modelsRes.json()) as {
        data: Array<{ id: string; owned_by: string }>;
      };
      expect(modelsJson.data.length).toBeGreaterThan(0);
      expect(modelsJson.data.every((m) => m.owned_by === "DeepSeek API")).toBe(true);
      expect(modelsJson.data.some((m) => m.id === "openai/gpt-oss-120b")).toBe(false);

      const groqNamespaceBlocked = await app.request(
        "/v1/chat/completions",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${openaiWildcardKey.id}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: "openai/gpt-oss-120b",
            messages: [{ role: "user", content: "hi" }],
          }),
        },
        env
      );
      expect(groqNamespaceBlocked.status).toBe(403);
    });

    it("returns empty /v1/models and 403 on inference when restricted=true with empty allowlist", async () => {
      const emptyRestrictedKey: VirtualApiKey = {
        id: "sk-vr-emptyrestricted0000003",
        name: "Empty Restricted",
        createdAt: "2026-11-28T00:00:00.000Z",
        restricted: true,
        allowedModels: [],
        totalRequests: 0,
        enabled: true,
      };
      const { env } = createTestEnv(
        {
          authToken: "master-token-123",
          virtualKeys: { [emptyRestrictedKey.id]: emptyRestrictedKey },
        },
        undefined
      );

      const modelsRes = await app.request(
        "/v1/models",
        { headers: { Authorization: `Bearer ${emptyRestrictedKey.id}` } },
        env
      );
      expect(modelsRes.status).toBe(200);
      const modelsJson = (await modelsRes.json()) as { data: unknown[] };
      expect(modelsJson.data).toEqual([]);

      const chatRes = await app.request(
        "/v1/chat/completions",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${emptyRestrictedKey.id}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: "gemini-3.8-flash",
            messages: [{ role: "user", content: "hi" }],
          }),
        },
        env
      );
      expect(chatRes.status).toBe(403);
    });

    it("routes unprefixed shared model name to the provider allowed by the restricted key", async () => {
      const agyOnlyKey: VirtualApiKey = {
        id: "sk-vr-agyonly000000000000004",
        name: "Antigravity Only",
        createdAt: "2026-11-28T00:00:00.000Z",
        restricted: true,
        allowedModels: ["antigravity/gemini-3.8-flash"],
        totalRequests: 0,
        enabled: true,
      };
      const { env } = createTestEnv(
        {
          authToken: "master-token-123",
          virtualKeys: { [agyOnlyKey.id]: agyOnlyKey },
        },
        undefined
      );
      await withCredentials(env);

      const modelsRes = await app.request(
        "/v1/models",
        { headers: { Authorization: `Bearer ${agyOnlyKey.id}` } },
        env
      );
      const modelsJson = (await modelsRes.json()) as {
        data: Array<{ id: string; owned_by: string }>;
      };
      expect(modelsJson.data).toHaveLength(1);
      expect(modelsJson.data[0].id).toBe("gemini-3.8-flash");
      expect(modelsJson.data[0].owned_by).toBe("Antigravity (Google Cloud Code Assist)");

      const cfg = await getAdminConfig(env);
      const plan = resolveCandidates(
        { model: "gemini-3.8-flash", messages: [{ role: "user", content: "hi" }] },
        cfg,
        {
          kind: "virtual",
          id: agyOnlyKey.id,
          name: agyOnlyKey.name,
          restricted: true,
          allowedModels: agyOnlyKey.allowedModels,
        }
      );
      expect(plan.candidates).toHaveLength(1);
      expect(plan.candidates[0].provider).toBe("antigravity");
    });

    it("allows combo visibility and blocks non-listed models when restricted to a combo", async () => {
      const userCombo: ComboConfig = {
        id: "my-combo",
        name: "My Combo",
        description: "saved user combo",
        strategy: "priority",
        targets: [{ provider: "gemini", model: "gemini-3.8-flash", priority: 1 }],
        enabled: true,
      };
      const comboOnlyKey: VirtualApiKey = {
        id: "sk-vr-comboonly0000000000005",
        name: "Combo Only",
        createdAt: "2026-11-28T00:00:00.000Z",
        restricted: true,
        allowedModels: ["my-combo"],
        totalRequests: 0,
        enabled: true,
      };
      const { env } = createTestEnv(
        {
          authToken: "master-token-123",
          virtualKeys: { [comboOnlyKey.id]: comboOnlyKey },
          combos: { "my-combo": userCombo },
        },
        undefined
      );
      await withCredentials(env);

      const modelsRes = await app.request(
        "/v1/models",
        { headers: { Authorization: `Bearer ${comboOnlyKey.id}` } },
        env
      );
      expect(modelsRes.status).toBe(200);
      const modelsJson = (await modelsRes.json()) as {
        data: Array<{ id: string; owned_by: string }>;
      };
      // A user-saved combo is the only entry this key may see, and no built-in
      // default combo can appear next to it any more.
      expect(modelsJson.data).toEqual([
        expect.objectContaining({ id: "my-combo", owned_by: "edgerouter-combos" }),
      ]);
    });

    it("does not crash when a restricted key's allowlist points at a deleted combo id", async () => {
      // The combo was removed from KV (there are no default combos to fall back
      // to), but the virtual key still lists it: the filtered list just omits it.
      const staleKey: VirtualApiKey = {
        id: "sk-vr-stalecombo000000000007",
        name: "Stale Combo",
        createdAt: "2026-11-28T00:00:00.000Z",
        restricted: true,
        allowedModels: ["removed-combo"],
        totalRequests: 0,
        enabled: true,
      };
      const { env } = createTestEnv(
        {
          authToken: "master-token-123",
          virtualKeys: { [staleKey.id]: staleKey },
        },
        undefined
      );
      await withCredentials(env);

      const modelsRes = await app.request(
        "/v1/models",
        { headers: { Authorization: `Bearer ${staleKey.id}` } },
        env
      );
      expect(modelsRes.status).toBe(200);
      const modelsJson = (await modelsRes.json()) as { data: Array<{ id: string }> };
      expect(modelsJson.data).toEqual([]);
    });

    it("only lists models from configured providers for an unrestricted key", async () => {
      const { env } = createTestEnv(
        {
          authToken: "master-token-123",
          virtualKeys: { [ACTIVE_VIRTUAL_KEY.id]: ACTIVE_VIRTUAL_KEY },
        },
        undefined
      );

      const modelsRes = await app.request(
        "/v1/models",
        { headers: { Authorization: `Bearer ${ACTIVE_VIRTUAL_KEY.id}` } },
        { ...env, GEMINI_API_KEYS: "AIzaTestKey123" }
      );
      expect(modelsRes.status).toBe(200);
      const modelsJson = (await modelsRes.json()) as {
        data: Array<{ id: string; owned_by: string }>;
      };
      const providerModels = modelsJson.data.filter((m) => m.owned_by !== "edgerouter-combos");
      const owners = new Set(providerModels.map((m) => m.owned_by));
      expect(providerModels.length).toBeGreaterThan(0);
      expect(owners.has("Google Gemini (AI Studio)")).toBe(true);
      expect(owners.has("Antigravity (Google Cloud Code Assist)")).toBe(false);
      expect(owners.has("OpenAI")).toBe(false);
      expect(owners.has("Groq")).toBe(false);
    });

    it("enforces dailyBudgetUsd on virtual keys with HTTP 402", async () => {
      const budgetedKey: VirtualApiKey = {
        id: "sk-vr-budgeted00000000000006",
        name: "Budgeted Key",
        createdAt: "2026-11-28T00:00:00.000Z",
        restricted: false,
        allowedModels: ["*"],
        dailyBudgetUsd: 1.0,
        totalRequests: 0,
        enabled: true,
      };
      const { env } = createTestEnv(
        {
          authToken: "master-token-123",
          virtualKeys: { [budgetedKey.id]: budgetedKey },
        },
        undefined
      );
      const today = new Date().toISOString().slice(0, 10);
      const usageKey = `usage:${budgetedKey.id}:day:${today}`;
      // The budget reads the record plus its isolate shards (P1-C3).
      const usageRecord = JSON.stringify({
        promptTokens: 1000,
        completionTokens: 1000,
        totalTokens: 2000,
        estimatedCostUsd: 1.25,
        requestCount: 5,
        lastUpdated: Date.now(),
      });
      (env.OMNI_CACHE as any).get = async (k: string | string[]) => {
        if (Array.isArray(k)) return new Map(k.map((name) => [name, name === usageKey ? usageRecord : null]));
        return k === usageKey ? usageRecord : null;
      };

      const res = await app.request(
        "/v1/chat/completions",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${budgetedKey.id}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: "gemini-3.8-flash",
            messages: [{ role: "user", content: "hi" }],
          }),
        },
        env
      );
      expect(res.status).toBe(402);
      const body = (await res.json()) as { error: { type: string } };
      expect(body.error.type).toBe("budget_exceeded");
    });
  });
});
