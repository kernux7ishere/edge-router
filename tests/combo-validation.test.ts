import { describe, expect, it } from "vitest";
import { comboIssuesFor, comboProviderChoices } from "../web/src/lib/comboValidation";
import type { ProviderItem } from "../web/src/lib/api";

function provider(overrides: Partial<ProviderItem> & Pick<ProviderItem, "id" | "name">): ProviderItem {
  return {
    isBuiltIn: true,
    enabled: true,
    keyCount: 1,
    models: [],
    allModels: [],
    ...overrides,
  } as ProviderItem;
}

describe("combo provider choices (QA P1-14)", () => {
  it("includes a keyed provider with no catalogued models", () => {
    const huggingface = provider({ id: "huggingface", name: "HuggingFace", models: [] });
    expect(comboProviderChoices([huggingface]).map((p) => p.id)).toEqual(["huggingface"]);
  });

  it("excludes disabled providers and providers with no usable credential", () => {
    const choices = comboProviderChoices([
      provider({ id: "off", name: "Off", enabled: false }),
      provider({ id: "nokey", name: "No key", keyCount: 0, hasEnvKey: false }),
      provider({ id: "allDisabled", name: "All disabled", credentials: [{ enabled: false } as never] }),
      provider({ id: "ok", name: "Ok", models: ["m"] }),
      provider({ id: "env", name: "Env", keyCount: 0, hasEnvKey: true }),
    ]);
    expect(choices.map((p) => p.id)).toEqual(["ok", "env"]);
  });
});

describe("combo target issues (QA P1-15)", () => {
  const withModels = provider({ id: "gemini", name: "Gemini", models: ["gemini-2.5-flash"] });
  const noModels = provider({ id: "huggingface", name: "HuggingFace", models: [], allModels: [] });
  const providers = [withModels, noModels];

  it("accepts a known model", () => {
    expect(
      comboIssuesFor(providers, [{ provider: "gemini", model: "gemini-2.5-flash" }])[0]
    ).toEqual({ dead: false, unknownModel: false, unverifiable: false });
  });

  it("flags an unknown model on a provider that has models", () => {
    expect(comboIssuesFor(providers, [{ provider: "gemini", model: "nope" }])[0]).toEqual({
      dead: false,
      unknownModel: true,
      unverifiable: false,
    });
  });

  it("marks every model of a provider with no known models as unverified", () => {
    expect(comboIssuesFor(providers, [{ provider: "huggingface", model: "typo" }])[0]).toEqual({
      dead: false,
      unknownModel: false,
      unverifiable: true,
    });
  });

  it("flags a provider that is missing or dead", () => {
    expect(comboIssuesFor(providers, [{ provider: "gone", model: "m" }])[0].dead).toBe(true);
    expect(
      comboIssuesFor(providers, [{ provider: "gemini", model: "gemini-2.5-flash" }], new Set(["gemini"]))[0].dead
    ).toBe(true);
  });
});
