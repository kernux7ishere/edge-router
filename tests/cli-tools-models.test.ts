import { describe, expect, it } from "vitest";
import {
  filterCliModels,
  hasConcreteModel,
  isWildcardModel,
  keyOptionLabel,
  listCliModelOptions,
  pickValidModel,
  restrictedModelOptions,
} from "../web/src/lib/cliModels";
import type { ComboConfig, ProviderItem } from "../web/src/lib/api";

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

function combo(id: string, overrides: Partial<ComboConfig> = {}): ComboConfig {
  return { id, name: id, strategy: "priority", enabled: true, targets: [], ...overrides } as ComboConfig;
}

describe("CLI model helpers (QA P1-11 / P2-7 / P2-8 / P2-9)", () => {
  describe("wildcard detection", () => {
    it("flags patterns, not real ids", () => {
      expect(isWildcardModel("river/*")).toBe(true);
      expect(isWildcardModel("*")).toBe(true);
      expect(isWildcardModel("gemini/gemini-2.5-*")).toBe(true);
      expect(isWildcardModel("river/river-1")).toBe(false);
      expect(isWildcardModel("my-combo")).toBe(false);
    });
  });

  describe("restrictedModelOptions", () => {
    it("keeps wildcard entries but marks them, and drops a lone '*'", () => {
      const options = restrictedModelOptions({ allowedModels: ["river/*", "openai/gpt-5", "*"] });
      expect(options.map((o) => o.value)).toEqual(["river/*", "openai/gpt-5"]);
      expect(options[0].wildcard).toBe(true);
      expect(options[0].kind).toBe("combo");
      expect(options[1].wildcard).toBe(false);
    });

    it("survives a null key", () => {
      expect(restrictedModelOptions(null)).toEqual([]);
    });
  });

  describe("pickValidModel", () => {
    const options = restrictedModelOptions({ allowedModels: ["river/*", "openai/gpt-5"] });

    it("never auto-selects a wildcard as the fallback (P1-11)", () => {
      expect(pickValidModel(options, "my-combo")).toBe("openai/gpt-5");
    });

    it("keeps a concrete current selection", () => {
      expect(pickValidModel(options, "openai/gpt-5")).toBe("openai/gpt-5");
    });

    it("keeps a wildcard only when the user literally picked it", () => {
      expect(pickValidModel(options, "river/*")).toBe("river/*");
    });

    it("returns '' when only wildcards are allowed (P2-7 / P2-19)", () => {
      const onlyWildcards = restrictedModelOptions({ allowedModels: ["river/*"] });
      expect(hasConcreteModel(onlyWildcards)).toBe(false);
      const picked = pickValidModel(onlyWildcards, "whatever");
      expect(picked).toBe("");
      expect(hasConcreteModel(onlyWildcards)).toBe(false);
    });

    it("re-validates a stale model once the catalogue arrives (P2-8)", () => {
      // Before data loads the option list is empty: no concrete model exists,
      // so nothing is picked (never a built-in default name).
      expect(pickValidModel([], "my-combo")).toBe("");
      // After the catalogue loads, a model that no longer exists is replaced.
      const catalogue = listCliModelOptions(
        [provider({ id: "gemini", name: "Gemini", models: ["gemini-2.5-flash"] })],
        []
      );
      expect(pickValidModel(catalogue, "my-combo")).toBe("gemini/gemini-2.5-flash");
    });
  });

  describe("listCliModelOptions / filterCliModels", () => {
    it("lists enabled combos plus configured providers' models", () => {
      const options = listCliModelOptions(
        [
          provider({ id: "gemini", name: "Gemini", models: ["gemini-2.5-flash"] }),
          provider({ id: "off", name: "Off", models: ["m"], enabled: false }),
        ],
        [combo("fast"), combo("hidden", { enabled: false })]
      );
      expect(options.map((o) => o.value)).toEqual(["fast", "gemini/gemini-2.5-flash"]);
      expect(options.every((o) => !o.wildcard)).toBe(true);
    });

    it("filters by id", () => {
      const options = restrictedModelOptions({ allowedModels: ["river/*", "openai/gpt-5"] });
      expect(filterCliModels(options, "gpt-5").map((o) => o.value)).toEqual(["openai/gpt-5"]);
    });
  });

  describe("keyOptionLabel (P2-9)", () => {
    const base = { name: "Mobile", keyPreview: "sk-…abc" };

    it("marks disabled keys", () => {
      expect(keyOptionLabel({ ...base, enabled: false })).toContain("(disabled)");
      expect(keyOptionLabel({ ...base, enabled: true })).not.toContain("disabled");
    });

    it("shows the restricted model count", () => {
      expect(
        keyOptionLabel({ ...base, restricted: true, allowedModels: ["a", "b"], enabled: true })
      ).toBe("Mobile — sk-…abc (2 models)");
    });
  });
});
