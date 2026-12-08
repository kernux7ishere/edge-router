// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react";
import { ThemeProvider } from "@web/lib/theme";
import { I18nProvider, useI18n } from "@web/i18n";
import { ToastProvider, useToast } from "@web/lib/toast";
import { ErrorBoundary } from "@web/components/ErrorBoundary";
import { KIND_BITS, canonLookupKey, decodeMeta } from "@web/lib/modelMeta";
import {
  disableCandidates,
  isTestableMeta,
  testableModels,
} from "@web/lib/modelTesting";
import type { ProviderItem } from "@web/lib/api";
import type { ModelTestResult } from "@web/lib/api";

/**
 * Regression for the ProviderDetailPage TDZ crash (2026-12-08).
 *
 * The page read `metaFor` from `handleTestModels` and `failedModelsForDisable`
 * before its `const metaFor = …` declaration. Both run during render (the
 * filter's arrow body and the `useMemo` factory), so the first render with a
 * real provider threw
 *   ReferenceError: Cannot access 'metaFor' before initialization
 * and React unmounted the whole tree (black screen, no ErrorBoundary back then).
 *
 * The page itself needs jsdom + the automatic JSX runtime, which the node-level
 * suite does not run in. This test instead replays exactly what the page does
 * during render, in the same order, against the real server payload captured
 * from `/api/admin/config` — plus static checks that the declarations come
 * before every use and that no component dereferences `searchConfig` fields
 * unchecked.
 */

import { readFileSync } from "node:fs";
import path from "node:path";

const read = (rel: string) => readFileSync(path.resolve(__dirname, "..", rel), "utf8");

describe("ProviderDetailPage render data path", () => {
  it("resolves meta for every provider the way the page's memos do", () => {
    // A payload shape as `/api/admin/config` returns it (`modelMeta` keyed by
    // canonical id, `providers` with the catalog ids).
    const payload = {
      modelMeta: {
        "llama-3.3-70b-versatile": [1, 1, 128000, 4, 1],
        "bge-m3": [2, 0, 0, 4, 1],
        "clef-omni": [32, 0, 64000, 4, 1],
      } as Record<string, [number, number, number, number, number]>,
    };
    const modelMeta = payload.modelMeta;
    // Same helper the page declares *before* the memos that use it.
    const metaFor = (providerIdForKey: string, modelId: string) =>
      decodeMeta(modelMeta[canonLookupKey(providerIdForKey, modelId)]);

    const provider = {
      id: "cloudflare-ai",
      models: ["@cf/baai/bge-m3", "@cf/cloudflare/clef-omni", "@cf/meta/llama-3.3-70b-instruct-fp8-fast"],
    } as unknown as ProviderItem;
    expect(modelMeta[canonLookupKey(provider.id, provider.models[0])]?.[0]).toBe(KIND_BITS.embedding);
    expect(modelMeta[canonLookupKey(provider.id, provider.models[1])]?.[0]).toBe(KIND_BITS.decision);

    // `handleTestModels(selected)` filters, and the disable memo classifies —
    // both call `metaFor` during render.
    expect(testableModels([provider.models[0], provider.models[1]], provider.id, metaFor)).toEqual([]);
    expect(isTestableMeta(metaFor(provider.id, "unknown-model"))).toBe(true);
    const failures = [
      { provider: provider.id, model: "@cf/baai/bge-m3", status: 400, success: false, latency_ms: 1, classification: "other_error" },
    ] as unknown as ModelTestResult[];
    // Non-chat kinds are never offered for disabling.
    expect(disableCandidates(failures, provider.id, metaFor)).toEqual([]);
  });

  it("declares modelMeta/metaFor before handleTestModels and the disable memo", () => {
    const src = read("web/src/pages/ProviderDetailPage.tsx");
    const at = (needle: string) => {
      const i = src.indexOf(needle);
      expect(i, `missing ${needle}`).toBeGreaterThan(-1);
      return i;
    };
    const metaForDecl = at("const metaFor = (providerIdForKey");
    const modelMetaDecl = at("const modelMeta = config?.modelMeta");
    for (const use of [
      "testableModels(requested, provider.id, metaFor)",
      "disableCandidates(Object.values(testResults), provider.id, metaFor)",
      "isTestableMeta(metaFor(provider.id, m))",
    ]) {
      const useAt = at(use);
      expect(modelMetaDecl, `modelMeta used before declaration by ${use}`).toBeLessThan(useAt);
      expect(metaForDecl, `metaFor used before declaration by ${use}`).toBeLessThan(useAt);
    }
  });

  it("never dereferences searchConfig fields unchecked", () => {
    const src = read("web/src/pages/ProviderDetailPage.tsx");
    // `searchConfig?.engines.find(` crashes when engines is absent.
    expect(src).not.toMatch(/searchConfig\?\.engines\./);
    expect(src).not.toMatch(/searchConfig\?\.order\./);
    expect(src).not.toMatch(/searchConfig\.example\./);
  });
});

// The ErrorBoundary is the safety net that turns the next render error into a
// message instead of a black screen.
Object.assign(globalThis, { matchMedia: undefined });
Object.defineProperty(window, "matchMedia", {
  writable: true,
  value: (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }),
});

const flush = async (rounds = 6) => {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
};

describe("ErrorBoundary", () => {
  let host: HTMLDivElement | null = null;
  let root: Root | null = null;
  const Host = () => {
    const { t } = useI18n();
    const { notify } = useToast();
    notify;
    return createElement("span", { id: "t" }, t("common.loading"));
  };
  afterEach(() => {
    if (root) act(() => root!.unmount());
    root = null;
    host?.remove();
    host = null;
    vi.restoreAllMocks();
  });

  it("renders its children (Theme + I18n + Toast providers wire up)", async () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => {
      root!.render(
        createElement(
          ThemeProvider,
          null,
          createElement(I18nProvider, null, createElement(ToastProvider, null, createElement(Host))),
        ),
      );
    });
    await flush();
    expect(host.textContent).toContain("Loading");
  });

  it("shows a recoverable error page instead of unmounting the app", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const Broken = () => {
      throw new Error("Cannot access 'metaFor' before initialization");
    };
    act(() => {
      root!.render(createElement(ErrorBoundary, null, createElement(Broken)));
    });
    await flush(3);
    quiet.mockRestore();
    expect(host.textContent).toContain("Cannot access 'metaFor' before initialization");
    expect(host.textContent).toContain("Reload");
  });
});
