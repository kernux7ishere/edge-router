import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import {
  getAdminConfig,
  invalidateCache,
  mutateAdminConfig,
  setStoredProviderCredentials,
} from "@/admin/store";
import { getProviderCredentials } from "@/routing/keyPool";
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

describe("QA2 workstream A — config/search/disclosure fixes", () => {
  beforeEach(() => invalidateCache());
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe("Bug 23 — GET /api/admin/search/config?provider trains the example on that engine", () => {
    it("uses the requested provider id in request, curl and sampleResponse", async () => {
      const env = createMockEnv();
      const res = await app.request("/api/admin/search/config?provider=firecrawl", { headers: auth }, env);
      expect(res.status).toBe(200);
      const json = (await res.json()) as any;
      expect(json.example.request.provider).toBe("firecrawl");
      expect(json.example.curl).toContain('"provider":"firecrawl"');
      expect(json.example.sampleResponse.provider).toBe("firecrawl");
      expect(json.example.sampleResponse.results[0].engine).toBe("firecrawl");
    });

    it("keeps the global (active engine) example when no provider is given", async () => {
      const env = createMockEnv();
      await mutateAdminConfig(env, (cfg) => {
        cfg.searchConfig = { ...(cfg.searchConfig || {}), activeProvider: "exa" };
      });
      const res = await app.request("/api/admin/search/config", { headers: auth }, env);
      const json = (await res.json()) as any;
      expect(json.activeProvider).toBe("exa");
      expect(json.example.request.provider).toBe("exa");
      expect(json.example.curl).toContain('"provider":"exa"');
      expect(json.example.sampleResponse.provider).toBe("exa");
    });

    it("falls back to the active engine for an unknown provider id", async () => {
      const env = createMockEnv();
      const res = await app.request("/api/admin/search/config?provider=nope", { headers: auth }, env);
      const json = (await res.json()) as any;
      expect(json.example.request.provider).toBe("auto");
      // Auto resolves to the first cascade engine in the sample response.
      expect(json.example.sampleResponse.provider).toBe("tavily");
    });
  });

  describe("Bug 24 — POST /api/admin/search refuses keyless-connection engines", () => {
    it("returns 400 and keeps the config when the engine has no usable credential", async () => {
      const env = createMockEnv();
      await mutateAdminConfig(env, (cfg) => {
        cfg.searchConfig = { ...(cfg.searchConfig || {}), activeProvider: "auto" };
      });
      const res = await app.request(
        "/api/admin/search",
        { method: "POST", headers: auth, body: JSON.stringify({ activeProvider: "firecrawl" }) },
        env,
      );
      expect(res.status).toBe(400);
      const json = (await res.json()) as any;
      expect(json.ok).toBe(false);
      expect(json.error).toContain("Firecrawl");
      const cfg = await getAdminConfig(env);
      expect(cfg.searchConfig?.activeProvider).toBe("auto");
    });

    it("only counts enabled credentials as usable", async () => {
      const env = createMockEnv();
      await setStoredProviderCredentials(env, "firecrawl", [
        { apiKey: "fc-disabled-key", enabled: false },
      ]);
      const res = await app.request(
        "/api/admin/search",
        { method: "POST", headers: auth, body: JSON.stringify({ activeProvider: "firecrawl" }) },
        env,
      );
      expect(res.status).toBe(400);
    });

    it("activates the engine once a credential is stored", async () => {
      const env = createMockEnv();
      await setStoredProviderCredentials(env, "firecrawl", [{ apiKey: "fc-live-key" }]);
      const res = await app.request(
        "/api/admin/search",
        { method: "POST", headers: auth, body: JSON.stringify({ activeProvider: "firecrawl" }) },
        env,
      );
      expect(res.status).toBe(200);
      const cfg = await getAdminConfig(env);
      expect(cfg.searchConfig?.activeProvider).toBe("firecrawl");
    });

    it("accepts a key submitted in the same request that activates the engine", async () => {
      const env = createMockEnv();
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })),
      );
      const res = await app.request(
        "/api/admin/search",
        {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ activeProvider: "tavily", tavilyApiKey: "tvly-live-key-1234" }),
        },
        env,
      );
      expect(res.status).toBe(200);
      const cfg = await getAdminConfig(env);
      expect(cfg.searchConfig?.activeProvider).toBe("tavily");
    });

    it("keeps keyless engines (Jina Reader) activatable", async () => {
      const env = createMockEnv();
      const res = await app.request(
        "/api/admin/search",
        { method: "POST", headers: auth, body: JSON.stringify({ activeProvider: "jina-reader" }) },
        env,
      );
      expect(res.status).toBe(200);
      const cfg = await getAdminConfig(env);
      expect(cfg.searchConfig?.activeProvider).toBe("jina-reader");
    });
  });

  describe("Bug 17 — toggling a failed model uses the canonical provider/model key", () => {
    it("disables a slashed custom model with the same key GET /admin/config reads back", async () => {
      const env = createMockEnv();
      const model = "deepseek-ai/DeepSeek-V4.1-Flash";
      await mutateAdminConfig(env, (cfg) => {
        cfg.customProviders = {
          ...(cfg.customProviders || {}),
          river: {
            id: "river",
            name: "River AI",
            baseUrl: "https://river.test/v1",
            protocol: "openai",
            apiKeys: [],
            models: [model],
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

      // Exactly what handleDisableFailedModels now sends: result.model as-is.
      const res = await app.request(
        "/api/admin/models/toggle",
        { method: "POST", headers: auth, body: JSON.stringify({ provider: "river", model, enabled: false }) },
        env,
      );
      expect(res.status).toBe(200);

      const cfg = await getAdminConfig(env);
      expect(cfg.modelStates[`river/${model}`]?.enabled).toBe(false);

      const configRes = await app.request("/api/admin/config", { headers: auth }, env);
      const json = (await configRes.json()) as any;
      const river = json.providers.find((p: any) => p.id === "river");
      // The model is gone from the enabled list, i.e. the disable actually took.
      expect(river.models).not.toContain(model);
      expect(river.allModels).toContain(model);
    });
  });

  describe("credential helpers shared with the UI", () => {
    it("getProviderCredentials returns nothing for a provider with only disabled keys", async () => {
      const env = createMockEnv();
      await setStoredProviderCredentials(env, "serper", [{ apiKey: "s-off", enabled: false }]);
      expect(await getProviderCredentials(env, "serper")).toHaveLength(0);
    });
  });
});
