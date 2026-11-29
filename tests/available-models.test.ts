import { describe, expect, it } from "vitest";
import type { ProviderModelSource } from "../web/src/lib/availableModels";
import {
  isProviderConfigured,
  listAvailableModels,
  sortModelsByEnabled,
} from "../web/src/lib/availableModels";

function provider(
  overrides: Partial<ProviderModelSource> & Pick<ProviderModelSource, "id" | "name">
): ProviderModelSource {
  return {
    enabled: true,
    keyCount: 1,
    models: [],
    ...overrides,
  };
}

describe("available models", () => {
  it("requires an enabled provider with an active credential and enabled models", () => {
    expect(isProviderConfigured(provider({ id: "gemini", name: "Gemini", models: ["m"] }))).toBe(
      true
    );
    expect(
      isProviderConfigured(provider({ id: "gemini", name: "Gemini", models: ["m"], enabled: false }))
    ).toBe(false);
    expect(
      isProviderConfigured(provider({ id: "gemini", name: "Gemini", models: ["m"], keyCount: 0 }))
    ).toBe(false);
    expect(
      isProviderConfigured(provider({ id: "gemini", name: "Gemini", models: [] }))
    ).toBe(false);
    expect(
      isProviderConfigured(
        provider({
          id: "gemini",
          name: "Gemini",
          models: ["m"],
          credentials: [{ enabled: false }],
        })
      )
    ).toBe(false);
    expect(
      isProviderConfigured(provider({ id: "cloudflare-ai", name: "Cloudflare AI", models: ["m"], keyCount: 0 }))
    ).toBe(true);
  });

  it("only lists enabled models from configured providers", () => {
    const models = listAvailableModels([
      provider({
        id: "gemini",
        name: "Gemini",
        models: ["gemini-2.5-flash"],
        allModels: ["gemini-2.5-flash", "gemini-disabled"],
      }),
      provider({ id: "groq", name: "Groq", models: ["llama-3.3-70b"] }),
      provider({ id: "openai", name: "OpenAI", models: ["gpt-5"], keyCount: 0 }),
      provider({ id: "anthropic", name: "Anthropic", models: ["claude"], enabled: false }),
      provider({ id: "empty", name: "Empty", models: [] }),
    ]);

    expect(models.map((m) => m.value)).toEqual([
      "gemini/gemini-2.5-flash",
      "groq/llama-3.3-70b",
    ]);
  });

  it("does not duplicate already-qualified model ids", () => {
    const models = listAvailableModels([
      provider({
        id: "gemini",
        name: "Gemini",
        models: ["gemini-2.5-flash", "gemini/gemini-2.5-flash"],
      }),
    ]);

    expect(models).toHaveLength(1);
    expect(models[0].value).toBe("gemini/gemini-2.5-flash");
  });

  it("sorts disabled models to the bottom while preserving order inside each group", () => {
    const sorted = sortModelsByEnabled(["a", "b", "c", "d"], "gemini", {
      "gemini/b": { enabled: false },
      "gemini/d": { enabled: false },
    });

    expect(sorted).toEqual(["a", "c", "b", "d"]);
  });
});
