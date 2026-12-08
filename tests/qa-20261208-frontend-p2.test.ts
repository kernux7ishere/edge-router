import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  filterCliModels,
  listCliModelOptions,
  restrictedModelOptionsWithKnown,
  splitCliSearchTerms,
  unknownCliModelValues,
  type CliModelOption,
} from "@web/lib/cliModels";
import { maskProxyUrl, hostOf } from "@web/pages/ProxyPoolsPage";
import type { ComboConfig, ProviderItem } from "@web/lib/api";

/**
 * Frontend P2 sweep (2026-12-08).
 *
 * P2-1/P2-2/P2-3/P2-5/P2-6/P2-10 live in component bodies that are checked
 * from the source (the node suite has no renderer for them); the pure helpers
 * behind P2-11/P2-12/P2-27 are unit tested here.
 */

const read = (rel: string) => readFileSync(path.resolve(__dirname, "..", rel), "utf8");

const PROVIDER_DETAIL = "web/src/pages/ProviderDetailPage.tsx";
const ENDPOINT = "web/src/pages/EndpointPage.tsx";
const CLI_TOOLS = "web/src/pages/CliToolsPage.tsx";
const OAUTH_MODAL = "web/src/components/providers/OAuthModal.tsx";
const ADD_KEY = "web/src/components/providers/AddApiKeyModal.tsx";
const EDIT_CONNECTION = "web/src/components/providers/EditConnectionModal.tsx";
const PROXY_POOLS = "web/src/pages/ProxyPoolsPage.tsx";
const I18N = "web/src/i18n/index.tsx";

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

function combo(id: string): ComboConfig {
  return { id, name: id, strategy: "priority", enabled: true, targets: [] } as ComboConfig;
}

const options = (...values: string[]): CliModelOption[] =>
  values.map((value) => ({ value, label: value, kind: "model" as const }));

describe("P2-11 filterCliModels implements -exclusion and /regex/", () => {
  const catalogue = options(
    "groq/llama-3.3-70b-versatile",
    "groq/qwen-3.8-27b",
    "openai/gpt-5",
    "river/deepseek-ai/DeepSeek-V4.1-Flash",
  );

  it("keeps the plain substring behaviour", () => {
    expect(filterCliModels(catalogue, "70b").map((o) => o.value)).toEqual([
      "groq/llama-3.3-70b-versatile",
    ]);
    expect(filterCliModels(catalogue, "  ")).toBe(catalogue);
  });

  it("excludes -term matches", () => {
    const result = filterCliModels(catalogue, "groq -qwen").map((o) => o.value);
    expect(result).toEqual(["groq/llama-3.3-70b-versatile"]);
  });

  it("matches /regex/ (case-insensitive by default, flags honoured)", () => {
    expect(filterCliModels(catalogue, "/deepseek/").map((o) => o.value)).toEqual([
      "river/deepseek-ai/DeepSeek-V4.1-Flash",
    ]);
    expect(filterCliModels(catalogue, "/^openai\\//").map((o) => o.value)).toEqual(["openai/gpt-5"]);
    // Without the implicit `i`, the exact case still matches.
    expect(filterCliModels(catalogue, "/DeepSeek/").map((o) => o.value)).toHaveLength(1);
    // A `-` before a regex excludes it.
    expect(filterCliModels(catalogue, "/groq/ -/qwen/").map((o) => o.value)).toEqual([
      "groq/llama-3.3-70b-versatile",
    ]);
  });

  it("falls back to literal text for an invalid /regex", () => {
    // `/[a-/` never compiles: it must not throw, and simply matches nothing.
    expect(() => filterCliModels(catalogue, "/[a-/")).not.toThrow();
    expect(splitCliSearchTerms("/[a-/")[0].kind).toBe("include");
  });

  it("supports quoted phrases and combines include + exclude", () => {
    expect(filterCliModels(catalogue, '"gpt-5"').map((o) => o.value)).toEqual(["openai/gpt-5"]);
    expect(filterCliModels(catalogue, "llama -gpt").map((o) => o.value)).toEqual([
      "groq/llama-3.3-70b-versatile",
    ]);
  });
});

describe("P2-12 stale allowlist entries are flagged like the Endpoint page", () => {
  const providers = [
    provider({ id: "groq", name: "Groq", models: ["llama-3.3-70b-versatile"] }),
    provider({ id: "river", name: "River", models: ["river-1"] }),
  ];
  const combos = [combo("omni-free")];

  it("uses the same unknownModelValues rule", () => {
    expect(
      unknownCliModelValues(
        ["groq/llama-3.3-70b-versatile", "groq/gone-forever", "omni-free", "retired-combo", "river/*"],
        providers,
        combos,
      ),
    ).toEqual(["groq/gone-forever", "retired-combo"]);
  });

  it("marks unknown entries and never turns them into a concrete snippet model", () => {
    const opts = restrictedModelOptionsWithKnown(
      { allowedModels: ["groq/gone-forever", "groq/llama-3.3-70b-versatile"] },
      providers,
      combos,
    );
    expect(opts.map((o) => o.value)).toEqual(["groq/gone-forever", "groq/llama-3.3-70b-versatile"]);
    expect(opts[0].unknown).toBe(true);
    expect(opts[1].unknown).toBeUndefined();
  });

  it("leaves a custom-key / unrestricted catalogue untouched (no unknown flags)", () => {
    const catalogue = listCliModelOptions(providers, combos);
    expect(catalogue.some((o) => o.unknown)).toBe(false);
  });

  it("CliToolsPage wires the flags into the picker and the snippet guard", () => {
    const src = read(CLI_TOOLS);
    expect(src).toContain("restrictedModelOptionsWithKnown");
    expect(src).toContain("cli.unknownFiltered");
    expect(src).toMatch(/noUsableModel \|\| selectedUnknown/);
  });
});

describe("P2-27 proxy pool helpers", () => {
  it("masks credentials in rendered proxy URLs", () => {
    expect(maskProxyUrl("socks5h://user:password@host:1080")).toBe("socks5h://user:••••@host:1080");
    expect(maskProxyUrl("http://host:8080")).toBe("http://host:8080");
    expect(maskProxyUrl("not a url")).toBe("not a url");
  });

  it("hostOf still summarises a URL", () => {
    expect(hostOf("socks5://user:pw@1.2.3.4:1080")).toBe("socks5://1.2.3.4:1080");
  });

  it("Batch Import never pre-fills text and delete uses ConfirmModal", () => {
    const src = read(PROXY_POOLS);
    expect(src).toContain("<ConfirmModal");
    // The import box starts empty on both entry points.
    expect(src).not.toMatch(/useState\(['"]socks5/);
    expect(src).not.toMatch(/setBatchText\(['"][^'"]+['"]\)/);
  });
});

describe("source guards for the component-level fixes", () => {
  it("P2-1: zero-passed test runs are not a success toast", () => {
    const src = read(PROVIDER_DETAIL);
    expect(src).toContain('if (tested > 0 && okCount === 0) notify("error", summary)');
    expect(src).toContain('else if (okCount < tested) notify("warning", summary)');
  });

  it("P2-2: antigravity status is fetched separately and degrades to unknown", () => {
    const src = read(PROVIDER_DETAIL);
    expect(src).not.toMatch(/Promise\.all\(\[\s*apiFetch<AdminConfigResponse>[\s\S]{0,200}antigravity\/status/);
    expect(src).toContain("setAgyStatusError");
    expect(src).toContain("providers.accountsUnknown");
  });

  it("P2-3: the disable dialog has an 'other' bucket", () => {
    const src = read(PROVIDER_DETAIL);
    expect(src).toContain("providers.disableFailedOther");
    expect(src).toMatch(/return \{ qualifying, transient, other \}/);
  });

  it("P2-5: an empty disabled list is not a success toast", () => {
    const src = read(PROVIDER_DETAIL);
    expect(src).toContain('notify("info", "No models were disabled")');
  });

  it("P2-6: the OAuth success message is origin-checked", () => {
    const src = read(OAUTH_MODAL);
    const handler = src.slice(src.indexOf('event.data?.type === "antigravity_oauth_success"') - 400);
    expect(handler).toContain("event.origin !== ownOrigin");
  });

  it("P2-4: priority is clamped to max on save", () => {
    expect(read(ADD_KEY)).toMatch(/Math\.min\(Math\.max\(1, defaultPriority\)/);
    expect(read(EDIT_CONNECTION)).toMatch(/Math\.min\(highest, Math\.max\(1, rawPriority\)\)/);
  });

  it("P2-10: a restricted key with an empty allowlist needs a confirm", () => {
    const src = read(ENDPOINT);
    expect(src).toContain("confirmEmptyAllowlist");
    expect(src).toContain("if (formRestricted && allowedModels.length === 0 && !confirmEmptyAllowlist)");
  });

  it("Decide entry: Endpoint card + CLI section are present with i18n", () => {
    // The single decision endpoint (unify brief): `/v1/decide` is gone.
    expect(read(ENDPOINT)).toContain("/v1/decisions");
    expect(read(CLI_TOOLS)).toContain("/v1/decisions");
    expect(read(ENDPOINT)).not.toContain("/v1/decide\"");
    expect(read(CLI_TOOLS)).not.toContain("/v1/decide\"");
    const i18n = read(I18N);
    for (const key of ["endpoint.decideTitle", "endpoint.decideKeyNote", "cli.decideSection"]) {
      // Defined once for en and once for vi.
      expect(i18n.split(`"${key}":`).length - 1).toBe(2);
    }
    expect(i18n).toContain("@cf/cloudflare/clef-omni");
  });
});
