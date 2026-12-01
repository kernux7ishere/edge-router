import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import { invalidateCache, mutateAdminConfig } from "@/admin/store";
import { classifyError } from "@/admin/providerTest";
import { filterCliModels, listCliModelOptions, pickValidModel } from "../web/src/lib/cliModels";
import type { ComboConfig, ProviderItem } from "../web/src/lib/api";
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

describe("QA round 2-6 remaining items", () => {
  beforeEach(() => invalidateCache());
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe("GitHub 'model not supported' classification", () => {
    it("is distinct from model_not_found and other_error", () => {
      expect(
        classifyError(400, '{"error":{"message":"The requested model is not supported."}}'),
      ).toBe("model_not_supported");
      expect(
        classifyError(400, '{"message":"The requested model is not accessible via the /chat/completions endpoint"}'),
      ).toBe("model_not_supported");
      // Unrelated 400s stay generic so a broken request is not mistaken for a plan limit.
      expect(classifyError(400, '{"error":{"message":"messages: field required"}}')).toBe("other_error");
      expect(classifyError(404, "model not found")).toBe("model_not_found");
    });
  });

  describe("Test Models streaming endpoint (Bug 13)", () => {
    async function seedProvider(env: EnvBindings, models: string[]) {
      await mutateAdminConfig(env, (cfg) => {
        cfg.customProviders = {
          ...(cfg.customProviders || {}),
          bay: {
            id: "bay",
            name: "Test Bay",
            baseUrl: "https://bay.test/v1",
            protocol: "openai",
            apiKeys: [],
            models,
            freeTier: false,
            costPerMillionInput: 0,
            costPerMillionOutput: 0,
            supportsStreaming: true,
            supportsTools: false,
            supportsVision: false,
          },
        };
        cfg.providerStates = { ...(cfg.providerStates || {}), bay: { enabled: true } };
      });
      await (env.OMNI_KEYS as unknown as KVNamespace).put(
        "credentials_bay",
        JSON.stringify([{ apiKey: "bay-key", enabled: true }]),
      );
      invalidateCache();
    }

    it("tests every model (no 12 cap) and streams one result per line", async () => {
      const env = createMockEnv();
      const models = Array.from({ length: 15 }, (_, i) => `m-${i}`);
      await seedProvider(env, models);

      const calls: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
          const body = init?.body ? JSON.parse(String(init.body)) : {};
          calls.push(body.model);
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }),
      );

      const res = await app.request("/api/admin/providers/bay/test-models", { method: "POST", headers: auth, body: "{}" }, env);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("ndjson");

      const lines = (await res.text()).split("\n").filter(Boolean).map((line) => JSON.parse(line));
      expect(lines[0]).toEqual({ type: "start", total: 15 });
      const results = lines.filter((l) => l.type === "result").map((l) => l.result.model);
      expect(results.sort()).toEqual([...models].sort());
      expect(lines[lines.length - 1]).toEqual({ type: "done" });
      // Every model was actually tested.
      expect(new Set(calls).size).toBe(15);
    });
  });

  describe("Web Search config endpoint", () => {
    it("exposes the active engine, the cascade order and an example", async () => {
      const env = createMockEnv();
      const res = await app.request("/api/admin/search/config", { headers: auth }, env);
      expect(res.status).toBe(200);
      const json = (await res.json()) as any;
      expect(json.order).toEqual(["tavily", "exa", "firecrawl", "serper"]);
      expect(json.engines.map((e: any) => e.id).sort()).toEqual(
        ["exa", "firecrawl", "jina-reader", "serper", "tavily"],
      );
      expect(json.example.endpoint).toContain("/v1/search");
      expect(json.example.curl).toContain("/v1/search");
    });
  });

  describe("CLI Tools model catalogue (Bug 11)", () => {
    const provider = (id: string, models: string[], enabled = true) =>
      ({
        id,
        name: id,
        isBuiltIn: id !== "river",
        enabled,
        baseUrl: "https://example.test/v1",
        defaultBaseUrl: "",
        hasCustomEndpoint: false,
        authType: "bearer",
        protocol: "openai",
        models,
        allModels: models,
        freeTier: false,
        supportsStreaming: true,
        supportsTools: true,
        supportsVision: false,
        keyCount: 1,
        keys: [],
      }) as unknown as ProviderItem;

    const combos = [{ id: "omni-free", name: "Omni", enabled: true } as unknown as ComboConfig];

    it("uses canonical provider/model ids with no truncation", () => {
      const providers = [
        provider("cloudflare-ai", ["@cf/meta/llama-3.1-8b-instruct"]),
        provider("river", ["deepseek-ai/DeepSeek-V4.1-Flash"]),
        provider("groq", Array.from({ length: 40 }, (_, i) => `g-${i}`)),
      ];
      const options = listCliModelOptions(providers, combos);
      const values = options.map((o) => o.value);
      expect(values).toContain("omni-free");
      expect(values).toContain("river/deepseek-ai/DeepSeek-V4.1-Flash");
      expect(values).toContain("cloudflare-ai/@cf/meta/llama-3.1-8b-instruct");
      // 40 groq models are all present (the old picker capped at 8/provider).
      expect(values.filter((v) => v.startsWith("groq/")).length).toBe(40);
      // No bare @cf id without the provider prefix.
      expect(values).not.toContain("@cf/meta/llama-3.1-8b-instruct");
    });

    it("searches the whole catalogue and keeps the selection valid", () => {
      const providers = [provider("groq", ["llama-3.3-70b-versatile", "qwen-3.8-27b"])];
      const options = listCliModelOptions(providers, combos);
      expect(filterCliModels(options, "70b").map((o) => o.value)).toEqual([
        "groq/llama-3.3-70b-versatile",
      ]);
      expect(pickValidModel(options, "groq/qwen-3.8-27b")).toBe("groq/qwen-3.8-27b");
      expect(pickValidModel(options, "not/here")).toBe(options[0].value);
    });
  });
});
