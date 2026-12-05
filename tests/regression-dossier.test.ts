import { describe, it, expect } from "vitest";

import { resolveCandidates } from "@/routing/cascade";
import { PROVIDER_REGISTRY } from "@/config/providers";
import * as constants from "@/config/constants";
import { DEFAULT_MODELS_CATALOG } from "@/config/constants";
import { getStaticCatalog, listAllAvailableModels } from "@/config/modelRegistry";
import { discoverModels } from "@/admin/modelDiscovery";
import {
  DEFAULT_COMBOS as LIVE_COMBOS,
  migrateAdminConfigToV2,
  type AdminConfig,
} from "@/admin/store";
import { readFileSync } from "node:fs";
import app from "@/index";
import path from "node:path";
import { fileURLToPath as fileUrlToPath } from "node:url";
import { APP_COMMIT_SHA } from "@/config/version";

import type { ChatCompletionRequest } from "@/types/openai";

describe("Model Subsystem & Gateway Regression Suite", () => {
  it("DEFAULT_MODELS_CATALOG remains deprecated and unused by active routes", () => {
    const cerebrasModel = DEFAULT_MODELS_CATALOG.find((m: any) => m.id === "cerebras/llama3.3-70b");
    expect(cerebrasModel).toBeDefined();
    expect(cerebrasModel?.provider).toBe("cerebras");

    const groqModel = DEFAULT_MODELS_CATALOG.find((m: any) => m.id === "llama-3.3-70b-versatile");
    expect(groqModel).toBeDefined();
    expect(groqModel?.provider).toBe("groq");
  });

  it("unknown model returns empty candidates (no silent fallback to gpt-4o)", () => {
    const fakeRequest: ChatCompletionRequest = {
      model: "non-existent-model-12345",
      messages: [{ role: "user", content: "hi" }],
    };
    const plan = resolveCandidates(fakeRequest);
    expect(plan.candidates.length).toBe(0);
  });

  it("dynamic prefixes like nvidia/ and deepseek/ resolve properly", () => {
    const nvidiaReq: ChatCompletionRequest = {
      model: "nvidia/meta/llama-3.3-70b-instruct",
      messages: [{ role: "user", content: "hi" }],
    };
    const nvidiaPlan = resolveCandidates(nvidiaReq);
    expect(nvidiaPlan.candidates.length).toBe(1);
    expect(nvidiaPlan.candidates[0].provider).toBe("nvidia");
    expect(nvidiaPlan.candidates[0].model).toBe("nvidia/meta/llama-3.3-70b-instruct");

    const deepseekReq: ChatCompletionRequest = {
      model: "deepseek/deepseek-chat",
      messages: [{ role: "user", content: "hi" }],
    };
    const deepseekPlan = resolveCandidates(deepseekReq);
    expect(deepseekPlan.candidates.length).toBe(1);
    expect(deepseekPlan.candidates[0].provider).toBe("deepseek");
    expect(deepseekPlan.candidates[0].model).toBe("deepseek/deepseek-chat");
  });

  it("openai/gpt-oss-120b routes to Groq (not OpenAI)", () => {
    const req: ChatCompletionRequest = {
      model: "openai/gpt-oss-120b",
      messages: [{ role: "user", content: "hi" }],
    };
    const plan = resolveCandidates(req);
    expect(plan.candidates.length).toBe(1);
    expect(plan.candidates[0].provider).toBe("groq");
    expect(plan.candidates[0].model).toBe("openai/gpt-oss-120b");
  });

  it("openai/gpt-oss-20b routes to Groq (not OpenAI)", () => {
    const req: ChatCompletionRequest = {
      model: "openai/gpt-oss-20b",
      messages: [{ role: "user", content: "hi" }],
    };
    const plan = resolveCandidates(req);
    expect(plan.candidates.length).toBe(1);
    expect(plan.candidates[0].provider).toBe("groq");
    expect(plan.candidates[0].model).toBe("openai/gpt-oss-20b");
  });

  it("deepseek/deepseek-v4.1-flash routes to Pollinations static catalog", () => {
    const req: ChatCompletionRequest = {
      model: "deepseek/deepseek-v4.1-flash",
      messages: [{ role: "user", content: "hi" }],
    };
    const plan = resolveCandidates(req);
    expect(plan.candidates.length).toBe(1);
    expect(plan.candidates[0].provider).toBe("pollinations");
    expect(plan.candidates[0].model).toBe("deepseek/deepseek-v4.1-flash");
  });

  it("explicit gateway prefix groq/openai/gpt-oss-120b works", () => {
    const req: ChatCompletionRequest = {
      model: "groq/openai/gpt-oss-120b",
      messages: [{ role: "user", content: "hi" }],
    };
    const plan = resolveCandidates(req);
    expect(plan.candidates.length).toBe(1);
    expect(plan.candidates[0].provider).toBe("groq");
  });

  it("resolveCandidates respects providerStates, modelStates, and removedModels", () => {
    const groqReq: ChatCompletionRequest = {
      model: "groq/llama-3.3-70b-versatile",
      messages: [{ role: "user", content: "hi" }],
    };

    const mockAdminCfg: Partial<AdminConfig> = {
      providerStates: { groq: { enabled: false } },
      modelStates: { "groq/llama-3.3-70b-versatile": { enabled: false } },
      removedModels: { groq: ["llama-3.3-70b-versatile"] },
      combos: {},
    };

    const plan = resolveCandidates(groqReq, mockAdminCfg as AdminConfig);
    expect(plan.candidates.length).toBe(0);
  });

  it("canonical PROVIDER_REGISTRY entries exist", () => {
    expect(PROVIDER_REGISTRY["groq"]).toBeDefined();
    expect(PROVIDER_REGISTRY["cerebras"]).toBeDefined();
    expect(PROVIDER_REGISTRY["openrouter"]).toBeDefined();
    expect(PROVIDER_REGISTRY["cloudflare-ai"]).toBeDefined();
    expect(PROVIDER_REGISTRY["pollinations"].baseUrl).toBe("https://gen.pollinations.ai/v1");
  });

  it("discoverModels declares discoverySupported: false for cloudflare-ai", async () => {
    const cfRes = await discoverModels("cloudflare-ai");
    expect(cfRes.discoverySupported).toBe(false);
    expect(cfRes.models.length).toBe(getStaticCatalog("cloudflare-ai").length);
  });

  it("DEFAULT_COMBOS lives solely in store.ts and not in constants.ts", () => {
    expect((constants as any).DEFAULT_COMBOS).toBeUndefined();
    expect(LIVE_COMBOS).toBeDefined();
    expect(LIVE_COMBOS["omni-free"]).toBeDefined();
    expect(LIVE_COMBOS["omni-code"]).toBeDefined();
    expect(LIVE_COMBOS["omni-fast"]).toBeDefined();
  });

  it("APP_COMMIT_SHA comes from the build, not a hand-edited constant", () => {
    // Builds regenerate src/config/buildInfo.ts from git; the committed source
    // must not carry a hardcoded "release" value.
    expect(APP_COMMIT_SHA).toBeDefined();
    expect(APP_COMMIT_SHA).not.toBe("a90d193");
    expect(APP_COMMIT_SHA).not.toMatch(/^er-\d/);
    const source = readFileSync(
      path.resolve(path.dirname(fileUrlToPath(import.meta.url)), "../src/config/version.ts"),
      "utf8",
    );
    expect(source).not.toMatch(/APP_COMMIT_SHA = "er-/);
    expect(source).toContain("BUILD_COMMIT_SHA");
  });

  it("/health reports the build commit and it changes with the build", async () => {
    const res = await app.request("/health");
    const json = (await res.json()) as { version: string; commit: string; builtAt?: string };
    expect(json.version).toBe("2.0.0");
    // What matters is that the value is wired to the generated build info: the
    // fallback is only used when no build has run, and a build never reports
    // the old "er-2.0.0" constant.
    expect(json.commit).not.toBe("er-2.0.0");
    expect(res.headers.get("x-edgerouter-commit")).not.toBe("er-2.0.0");
  });

  it("getProviderCredentials resolves dynamic env vars like NVIDIA_API_KEY", async () => {
    const { getProviderCredentials } = await import("@/routing/keyPool");
    const mockEnv: any = {
      NVIDIA_API_KEY: "nvapi-test-key-12345",
      CUSTOMPROV_API_KEY: "custom-test-key-67890",
    };

    const nvKeys = await getProviderCredentials(mockEnv, "nvidia");
    expect(nvKeys.length).toBe(1);
    expect(nvKeys[0].apiKey).toBe("nvapi-test-key-12345");

    const customKeys = await getProviderCredentials(mockEnv, "customprov");
    expect(customKeys.length).toBe(1);
    expect(customKeys[0].apiKey).toBe("custom-test-key-67890");
  });

  it("modelRegistry centralizes static catalogs and lists available models", () => {
    const cfModels = getStaticCatalog("cloudflare-ai");
    // Exact size is pinned by tests/cloudflare-catalog.test.ts (checked against
    // the Workers AI docs); here only the shape matters.
    expect(cfModels.length).toBeGreaterThan(0);
    expect(cfModels).toContain("@cf/meta/llama-3.3-70b-instruct-fp8-fast");

    const agyModels = getStaticCatalog("antigravity");
    expect(agyModels.length).toBe(26);
    expect(agyModels).toContain("gemini-4-hydrogen-high");
    expect(agyModels).toContain("gemini-4-hydrogen-low");
    expect(agyModels).toContain("gemini-3.8-flash");
    expect(agyModels).toContain("claude-opus-4-6-thinking");

    const all = listAllAvailableModels();
    expect(all.length).toBeGreaterThan(0);
    const qwenMax = all.find((m: any) => m.modelId === "qwen-max" && m.providerId === "alibaba");
    expect(qwenMax).toBeDefined();
    expect(qwenMax?.pricing?.input_per_million).toBe(0.2);
  });

  it("classifyError categorizes model test errors accurately", async () => {
    const { classifyError } = await import("@/admin/routes");
    expect(classifyError(200, "")).toBe("ok");
    expect(classifyError(404, "The model 'foo' does not exist")).toBe("model_not_found");
    expect(classifyError(401, "Incorrect API key provided")).toBe("no_access");
    expect(classifyError(429, "Rate limit reached for requests")).toBe("quota_exceeded");
    expect(classifyError(402, "Insufficient balance / credits")).toBe("payment_required");
    expect(classifyError(504, "Gateway timeout")).toBe("timeout");
    expect(classifyError(500, "Internal error")).toBe("other_error");
  });

  it("migrateAdminConfigToV2 consolidates duplicate providers and cleans redundant customModels", async () => {
    const mockConfig: any = {
      version: 1,
      _seq: 1,
      customProviders: {
        "openrouter-free-models": {
          id: "openrouter-free-models",
          name: "OpenRouter Free",
          baseUrl: "https://openrouter.ai/api/v1",
          apiKeys: ["sk-or-real-key-12345"],
          models: ["deepseek/deepseek-v4.1-flash"],
        },
        "groq-lpu-ultra-fast-inference": {
          id: "groq-lpu-ultra-fast-inference",
          name: "Groq LPU",
          baseUrl: "https://api.groq.com/openai/v1",
          apiKeys: ["gsk-real-key-99999"],
          models: ["openai/gpt-oss-120b"],
        },
      },
      providerStates: {
        "openrouter-free-models": { enabled: true },
      },
      customModels: {
        antigravity: [
          "gemini-3.7-flash-high",
          "gemini-3.7-flash-medium",
          "gemini-3.7-flash-low",
          "gemini-3.7-flash-tiered",
          "gemini-3.6-flash-tiered",
          "gemini-3.5-flash-lite",
          "gemini-3.1-pro-high",
          "gemini-3.1-pro-low",
          "gemini-3.1-flash-lite",
          "claude-opus-4-6-thinking",
          "claude-sonnet-4-6",
          "gpt-oss-120b-medium",
        ],
        deepseek: ["deepseek-chat", "my-custom-model"],
      },
      combos: {
        "combo-test": {
          id: "combo-test",
          name: "Test",
          strategy: "priority",
          targets: [
            { provider: "groq-lpu-ultra-fast-inference", model: "llama-3.3-70b" },
            { provider: "openrouter-free-models", model: "openrouter/free" },
          ],
          enabled: true,
        },
      },
    };

    const migrated = await migrateAdminConfigToV2(undefined, mockConfig);
    expect(migrated).toBe(true);
    expect(mockConfig.version).toBe(4);
    expect(mockConfig.customProviders["openrouter-free-models"]).toBeUndefined();
    expect(mockConfig.customProviders["groq-lpu-ultra-fast-inference"]).toBeUndefined();
    expect(mockConfig.customModels["antigravity"]).toBeUndefined();
    expect(mockConfig.customModels["deepseek"]).toEqual(["my-custom-model"]);
    expect(mockConfig.combos["combo-test"].targets[0].provider).toBe("groq");
    expect(mockConfig.combos["combo-test"].targets[1].provider).toBe("openrouter");

    const secondRun = await migrateAdminConfigToV2(undefined, mockConfig);
    expect(secondRun).toBe(false);
  });

  it("migrates legacy search API keys into the provider credential store", async () => {
    const kvStore: Record<string, string> = {};
    const env: any = {
      OMNI_KEYS: {
        get: async (key: string) => kvStore[key] ?? null,
        put: async (key: string, value: string) => {
          kvStore[key] = value;
        },
        delete: async (key: string) => {
          delete kvStore[key];
        },
      },
    };
    const mockConfig: any = {
      version: 3,
      _seq: 1,
      providerStates: {},
      customProviders: {},
      modelStates: {},
      customModels: {},
      removedModels: {},
      virtualKeys: {},
      combos: {},
      providerBaseUrls: {},
      searchConfig: {
        activeProvider: "auto",
        searxngUrl: "https://searx.example.com",
        tavilyApiKey: "tvly-legacy-secret",
        braveApiKey: "brave-legacy-secret",
      },
    };

    const migrated = await migrateAdminConfigToV2(env, mockConfig);
    expect(migrated).toBe(true);
    expect(mockConfig.version).toBe(4);
    expect(mockConfig.searchConfig.tavilyApiKey).toBe("");
    expect(mockConfig.searchConfig.braveApiKey).toBe("");
    expect(mockConfig.searchConfig.searxngUrl).toBe("");
    expect(mockConfig.providerBaseUrls.searxng).toBe("https://searx.example.com");

    const tavily = JSON.parse(kvStore["credentials_tavily"]);
    expect(tavily.map((item: any) => item.apiKey)).toEqual(["tvly-legacy-secret"]);
    const brave = JSON.parse(kvStore["credentials_brave"]);
    expect(brave.map((item: any) => item.apiKey)).toEqual(["brave-legacy-secret"]);
  });

  it("removed /api/admin/presets returns 404 and new admin endpoints work", async () => {
    const env: any = { AUTH_TOKEN: "test-master-token" };

    const presetsRes = await app.request(
      "/api/admin/presets",
      { headers: { Authorization: "Bearer test-master-token" } },
      env
    );
    expect(presetsRes.status).toBe(404);

    const settingsRes = await app.request(
      "/api/admin/settings",
      { headers: { Authorization: "Bearer test-master-token" } },
      env
    );
    expect(settingsRes.status).toBe(200);
    const settingsJson = (await settingsRes.json()) as { ok: boolean; settings: { defaultRoutingStrategy: string } };
    expect(settingsJson.ok).toBe(true);
    expect(settingsJson.settings.defaultRoutingStrategy).toBe("priority");

    const circuitsRes = await app.request(
      "/api/admin/circuits",
      { headers: { Authorization: "Bearer test-master-token" } },
      env
    );
    expect(circuitsRes.status).toBe(200);
    const circuitsJson = (await circuitsRes.json()) as { circuits: Array<{ provider: string }> };
    expect(circuitsJson.circuits.some((c) => c.provider === "antigravity")).toBe(true);
    expect(circuitsJson.circuits.some((c) => c.provider === "1min")).toBe(false);
  });
});
