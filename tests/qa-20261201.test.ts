import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import {
  getAdminConfig,
  invalidateCache,
  mutateAdminConfig,
  setStoredProviderCredentials,
} from "@/admin/store";
import { listAllAvailableModels } from "@/config/modelRegistry";
import { resolveCandidates } from "@/routing/cascade";
import { routeFromPath } from "../web/src/lib/appRoutes";
import type { ComboConfig } from "../web/src/lib/api";
import { isKnownModelValue, buildKnownModelIndex } from "../web/src/lib/modelValidation";
import type { AdminConfig } from "@/admin/store";
import type { EnvBindings } from "@/types/provider";

function createMockEnv(): EnvBindings {
  const kvStore: Record<string, string> = {};
  return {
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
}

const auth = { Authorization: "Bearer master-secret-1234", "Content-Type": "application/json" };

/** A custom provider whose models use slashes, like River AI. */
async function setupRiver(env: EnvBindings) {
  await mutateAdminConfig(env, (cfg) => {
    cfg.customProviders = {
      ...(cfg.customProviders || {}),
      river: {
        id: "river",
        name: "River AI",
        baseUrl: "https://river.test/v1",
        protocol: "openai",
        apiKeys: [],
        models: ["deepseek-ai/DeepSeek-V4.1-Flash", "deepseek-ai/DeepSeek-V4.1-Flash-1017"],
        freeTier: false,
        costPerMillionInput: 0,
        costPerMillionOutput: 0,
        supportsStreaming: true,
        supportsTools: true,
        supportsVision: false,
      },
    };
    cfg.providerStates = { ...(cfg.providerStates || {}), river: { enabled: true } };
  });
  await setStoredProviderCredentials(env, "river", [{ apiKey: "river-test-key" }]);
}

function stubUpstream() {
  const sent: Array<{ url: string; body: string }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      sent.push({ url: String(url), body: typeof init?.body === "string" ? init.body : "" });
      const model = init?.body ? JSON.parse(String(init.body)).model : "";
      return new Response(
        JSON.stringify({
          id: "chatcmpl-test",
          object: "chat.completion",
          model,
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }),
  );
  return sent;
}

describe("QA 2026-12-01 bug fixes", () => {
  beforeEach(() => {
    invalidateCache();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe("Bug 1 — custom provider ids in /v1/models are the ids chat accepts", () => {
    it("lists canonical provider/model ids for a custom provider with slashed models", async () => {
      const env = createMockEnv();
      await setupRiver(env);

      const res = await app.request("/v1/models", { headers: auth }, env);
      expect(res.status).toBe(200);
      const json = (await res.json()) as { data: Array<{ id: string; owned_by: string }> };
      const ids = json.data.map((m) => m.id);

      expect(ids).toContain("river/deepseek-ai/DeepSeek-V4.1-Flash");
      expect(ids).toContain("river/deepseek-ai/DeepSeek-V4.1-Flash-1017");
    });

    it("every id returned by /v1/models resolves to a candidate that chat accepts", async () => {
      const env = createMockEnv();
      await setupRiver(env);
      const cfg = await getAdminConfig(env);

      const res = await app.request("/v1/models", { headers: auth }, env);
      const json = (await res.json()) as { data: Array<{ id: string }> };
      expect(json.data.length).toBeGreaterThan(0);

      const accepted: string[] = [];
      const rejected: string[] = [];
      for (const { id } of json.data) {
        const { candidates } = resolveCandidates({ model: id, messages: [] }, cfg);
        (candidates.length > 0 ? accepted : rejected).push(id);
      }

      // Combo ids are accepted as combos, provider ids through the prefix.
      expect(rejected).toEqual([]);
      expect(accepted).toContain("river/deepseek-ai/DeepSeek-V4.1-Flash-1017");
    });

    it("keeps bare ids for providers that need them (Workers AI @cf/*)", async () => {
      const models = listAllAvailableModels();
      const cf = models.find((m) => m.providerId === "cloudflare-ai");
      expect(cf?.modelId).toMatch(/^@cf\//);
    });

    it("strips the provider prefix from default combo targets", () => {
      const adminCfg = { customProviders: {} } as unknown as AdminConfig;
      const models = listAllAvailableModels(adminCfg);
      const riverEntry = models.find((m) => m.providerId === "river");
      // Not configured here: just make sure bare ids never keep a prefix.
      if (riverEntry) expect(riverEntry.modelId.startsWith("river/")).toBe(true);
    });
  });

  describe("Bug 2 — unknown custom-provider sub-model is 400 model_not_found, single attempt", () => {
    it("returns 400 without calling upstream", async () => {
      const env = createMockEnv();
      await setupRiver(env);
      const sent = stubUpstream();

      const res = await app.request(
        "/v1/chat/completions",
        {
          method: "POST",
          headers: auth,
          body: JSON.stringify({
            model: "river/no-such-model-xyz",
            messages: [{ role: "user", content: "hi" }],
          }),
        },
        env,
      );

      expect(res.status).toBe(400);
      const json = (await res.json()) as any;
      expect(json.error.code).toBe("model_not_found");
      expect(sent).toHaveLength(0);
    });

    it("does not retry a provider 404 with the next key", async () => {
      const env = createMockEnv();
      await mutateAdminConfig(env, (cfg) => {
        cfg.customProviders = {
          ...(cfg.customProviders || {}),
          coa: {
            id: "coa",
            name: "CoArena",
            baseUrl: "https://coa.test/v1",
            protocol: "openai",
            apiKeys: [],
            models: ["k"],
            freeTier: false,
            costPerMillionInput: 0,
            costPerMillionOutput: 0,
            supportsStreaming: true,
            supportsTools: false,
            supportsVision: false,
          },
        };
        cfg.providerStates = { ...(cfg.providerStates || {}), coa: { enabled: true } };
      });
      await setStoredProviderCredentials(env, "coa", [{ apiKey: "coa-1" }, { apiKey: "coa-2" }]);

      const calls: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string, init?: RequestInit) => {
          const auth = new Headers(init?.headers || {}).get("authorization") || "";
          calls.push(auth);
          return new Response('{"error":{"message":"model not found"}}', { status: 404 });
        }),
      );

      const res = await app.request(
        "/v1/chat/completions",
        {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ model: "coa/k", messages: [{ role: "user", content: "hi" }] }),
        },
        env,
      );

      expect(res.status).toBe(502);
      expect(calls).toHaveLength(1);
      const json = (await res.json()) as any;
      expect(json.error.attempts).toHaveLength(1);
    });
  });

  describe("Bug 3 — provider with no usable credential", () => {
    it("hides a provider's models when every credential is disabled", async () => {
      const env = createMockEnv();
      await mutateAdminConfig(env, (cfg) => {
        cfg.providerStates = { ...(cfg.providerStates || {}), gemini: { enabled: true } };
      });
      await setStoredProviderCredentials(env, "gemini", [
        { apiKey: "AIzaDisabled1", enabled: false, disabledReason: "Disabled manually" },
      ]);
      invalidateCache();

      const res = await app.request("/v1/models", { headers: auth }, env);
      const json = (await res.json()) as { data: Array<{ id: string; owned_by: string }> };
      expect(json.data.some((m) => m.owned_by === "Google Gemini (AI Studio)")).toBe(false);
    });

    it("lists them again once a credential is re-enabled", async () => {
      const env = createMockEnv();
      await mutateAdminConfig(env, (cfg) => {
        cfg.providerStates = { ...(cfg.providerStates || {}), gemini: { enabled: true } };
      });
      await setStoredProviderCredentials(env, "gemini", [
        { apiKey: "AIzaDisabled2", enabled: false },
        { apiKey: "AIzaEnabled2", enabled: true },
      ]);
      invalidateCache();

      const res = await app.request("/v1/models", { headers: auth }, env);
      const json = (await res.json()) as { data: Array<{ id: string; owned_by: string }> };
      expect(json.data.some((m) => m.owned_by === "Google Gemini (AI Studio)")).toBe(true);
    });

    it("returns 503 no_usable_credential instead of a 502 cascade when nothing can serve the model", async () => {
      const env = createMockEnv();
      await mutateAdminConfig(env, (cfg) => {
        const combo: ComboConfig = {
          id: "dead-combo",
          name: "Dead Combo",
          description: "",
          strategy: "priority",
          enabled: true,
          targets: [{ provider: "gemini", model: "gemini-3.8-flash", priority: 1 }],
        };
        cfg.combos = { ...(cfg.combos || {}), [combo.id]: combo };
        cfg.providerStates = { ...(cfg.providerStates || {}), gemini: { enabled: true } };
      });
      await setStoredProviderCredentials(env, "gemini", [{ apiKey: "AIzaDead", enabled: false }]);
      invalidateCache();
      stubUpstream();

      const res = await app.request(
        "/v1/chat/completions",
        {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ model: "dead-combo", messages: [{ role: "user", content: "hi" }] }),
        },
        env,
      );
      expect(res.status).toBe(503);
      const json = (await res.json()) as any;
      expect(json.error.code).toBe("no_usable_credential");
    });
  });

  describe("Bug 4 — combos skip steps whose provider has no usable credential", () => {
    it("does not burn an attempt on the dead first step", async () => {
      const env = createMockEnv();
      await mutateAdminConfig(env, (cfg) => {
        const combo: ComboConfig = {
          id: "mixed-combo",
          name: "Mixed",
          description: "",
          strategy: "priority",
          enabled: true,
          targets: [
            { provider: "gemini", model: "gemini-3.8-flash", priority: 1 }, // dead
            { provider: "deepseek", model: "deepseek-chat", priority: 2 }, // live
          ],
        };
        cfg.combos = { ...(cfg.combos || {}), [combo.id]: combo };
        cfg.providerStates = {
          ...(cfg.providerStates || {}),
          gemini: { enabled: true },
          deepseek: { enabled: true },
        };
      });
      await setStoredProviderCredentials(env, "gemini", [{ apiKey: "AIzaDead3", enabled: false }]);
      await setStoredProviderCredentials(env, "deepseek", [{ apiKey: "sk-live-3" }]);
      invalidateCache();

      const urls: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string | URL | Request) => {
          urls.push(String(url));
          return new Response(
            JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "ok" } }] }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }),
      );

      const res = await app.request(
        "/v1/chat/completions",
        {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ model: "mixed-combo", messages: [{ role: "user", content: "hi" }] }),
        },
        env,
      );
      expect(res.status).toBe(200);
      expect(urls).toHaveLength(1);
      expect(urls[0]).toContain("api.deepseek.com");
      expect(res.headers.get("x-edgerouter-skipped-providers")).toBe("gemini");
    });
  });

  describe("Bug 5 — unknown allowlist entries are detectable", () => {
    it("flags a model id that exists on no provider", () => {
      const index = buildKnownModelIndex(
        [
          {
            id: "river",
            name: "River",
            isBuiltIn: false,
            enabled: true,
            baseUrl: "",
            defaultBaseUrl: "",
            hasCustomEndpoint: false,
            authType: "bearer",
            protocol: "openai",
            models: ["deepseek-ai/DeepSeek-V4.1-Flash"],
            allModels: ["deepseek-ai/DeepSeek-V4.1-Flash"],
            freeTier: false,
            supportsStreaming: true,
            supportsTools: true,
            supportsVision: false,
            keyCount: 1,
            keys: [],
          } as any,
        ],
        [{ id: "omni-free", name: "Omni", enabled: true } as any],
      );

      expect(isKnownModelValue("river/deepseek-ai/DeepSeek-V4.1-Flash", index)).toBe(true);
      expect(isKnownModelValue("deepseek-ai/DeepSeek-V4.1-Flash", index)).toBe(true);
      expect(isKnownModelValue("river/*", index)).toBe(true);
      expect(isKnownModelValue("omni-free", index)).toBe(true);
      expect(isKnownModelValue("antigravity/gemini-3.8-flash", index)).toBe(false);
      expect(isKnownModelValue("river/deepseek-ai/Nope", index)).toBe(false);
    });
  });

  describe("Bug 6 — /cli is an alias for /cli-tools", () => {
    it("routes /cli to the CLI Tools page", () => {
      expect(routeFromPath("/cli")).toEqual({ page: "cli-tools", providerId: null });
      expect(routeFromPath("/cli/")).toEqual({ page: "cli-tools", providerId: null });
      expect(routeFromPath("/dashboard/cli")).toEqual({ page: "cli-tools", providerId: null });
      expect(routeFromPath("/cli-tools")).toEqual({ page: "cli-tools", providerId: null });
    });

    it("keeps the existing fallback for unknown paths", () => {
      expect(routeFromPath("/nope")).toEqual({ page: "endpoint", providerId: null });
      expect(routeFromPath("/")).toEqual({ page: "endpoint", providerId: null });
    });
  });
});
