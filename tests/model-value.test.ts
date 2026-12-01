import { describe, expect, it } from "vitest";
import type { ComboConfig, ProviderItem } from "../web/src/lib/api";
import { modelValueProviderIds, splitModelValue } from "../web/src/lib/modelValue";

function provider(id: string, models: string[] = []): ProviderItem {
  return {
    id,
    name: id,
    isBuiltIn: false,
    enabled: true,
    keyCount: 1,
    models,
    allModels: models,
    freeTier: false,
    supportsStreaming: true,
    supportsTools: true,
    supportsVision: false,
    baseUrl: "https://example.test/v1",
    protocol: "openai",
    authType: "bearer",
  } as unknown as ProviderItem;
}

const providers = [
  provider("river-ai", ["deepseek-ai/DeepSeek-V4.1-Flash", "deepseek-ai/DeepSeek-V4.1-Flash-1017"]),
  provider("gemini", ["gemini-3.8-flash", "gemini-2.5-flash"]),
  provider("pollinations", ["deepseek/deepseek-v4.1-flash", "openai"]),
];
const combos = [{ id: "omni-free", name: "Omni Free", enabled: true } as unknown as ComboConfig];

describe("splitModelValue", () => {
  it("keeps a slash-containing model name after the provider prefix", () => {
    expect(splitModelValue("river-ai/deepseek-ai/DeepSeek-V4.1-Flash", providers, combos)).toEqual({
      providerId: "river-ai",
      model: "deepseek-ai/DeepSeek-V4.1-Flash",
      isWildcard: false,
      isCombo: false,
    });
    // The same model served by pollinations keeps its bare name too.
    expect(splitModelValue("pollinations/deepseek/deepseek-v4.1-flash", providers, combos)).toEqual({
      providerId: "pollinations",
      model: "deepseek/deepseek-v4.1-flash",
      isWildcard: false,
      isCombo: false,
    });
  });

  it("treats a namespace-only value as a wildcard", () => {
    expect(splitModelValue("river-ai/*", providers, combos)).toMatchObject({
      providerId: "river-ai",
      model: "*",
      isWildcard: true,
    });
    expect(splitModelValue("river-ai", providers, combos).isWildcard).toBe(true);
  });

  it("recognizes combos", () => {
    expect(splitModelValue("omni-free", providers, combos).isCombo).toBe(true);
    expect(splitModelValue("omni-free", providers, combos).isWildcard).toBe(true);
  });

  it("treats unknown prefixes as part of the model (bare id)", () => {
    expect(splitModelValue("deepseek-ai/DeepSeek-V4.1-Flash", providers, combos)).toEqual({
      providerId: "",
      model: "deepseek-ai/DeepSeek-V4.1-Flash",
      isWildcard: false,
      isCombo: false,
    });
    expect(splitModelValue("gemini/gemini-3.8-flash", providers, combos)).toMatchObject({
      providerId: "gemini",
      model: "gemini-3.8-flash",
    });
  });

  it("matches the longest provider id first", () => {
    const ids = modelValueProviderIds([provider("riv"), provider("river-ai")], []);
    expect(ids[0]).toBe("river-ai");
    expect(splitModelValue("river-ai/deepseek-ai/x", [provider("riv"), provider("river-ai")], [])).toMatchObject({
      providerId: "river-ai",
      model: "deepseek-ai/x",
    });
  });

  it("handles empty values", () => {
    expect(splitModelValue("", providers, combos)).toEqual({
      providerId: "",
      model: "",
      isWildcard: false,
      isCombo: false,
    });
  });
});
