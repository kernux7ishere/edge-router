import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * The provider detail page loads `/api/admin/config` inside a `useCallback`
 * that lists `onConfigLoaded` in its dependency list. If the parent passes an
 * inline arrow, the callback is recreated on every render; each fetch calls
 * `onConfigLoaded` -> setState -> render -> new arrow -> fetch again. Infinite
 * request loop, and the page never leaves its spinner (blank/grey screen).
 *
 * These are source-level assertions because the loop needs a React scheduler.
 */

const ROOT = path.resolve(__dirname, "..");
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

describe("provider page loading loop", () => {
  it("App hands ProviderDetailPage a stable onConfigLoaded", () => {
    const app = read("web/src/App.tsx");
    expect(app).not.toMatch(/onConfigLoaded=\{\(cfg\)\s*=>/);
    expect(app).toMatch(/onConfigLoaded=\{handleConfigLoaded\}/);
    expect(app).toMatch(/const handleConfigLoaded = useCallback\(/);
  });

  it("the detail page fetch depends on onConfigLoaded (so the callback must be stable)", () => {
    const page = read("web/src/pages/ProviderDetailPage.tsx");
    const cb = page.slice(page.indexOf("const loadAll = useCallback("), page.indexOf("useEffect(", page.indexOf("const loadAll = useCallback(")));
    expect(cb).toMatch(/onConfigLoaded/);
    expect(cb).toMatch(/\}, \[[^\]]*onConfigLoaded[^\]]*\]\)/);
  });

  it("a failed load shows an error with a retry instead of spinning forever", () => {
    const page = read("web/src/pages/ProviderDetailPage.tsx");
    expect(page).toMatch(/setLoadError\(err/);
    expect(page).toMatch(/if \(loadError\)/);
    expect(page).toMatch(/common\.retry/);
  });

  it("ProvidersPage surfaces a list failure too", () => {
    const list = read("web/src/pages/ProvidersPage.tsx");
    expect(list).toMatch(/setLoadError\(err/);
    expect(list).toMatch(/providers\.listLoadFailed/);
  });

  it("both locales define every new key", () => {
    const i18n = read("web/src/i18n/index.tsx");
    for (const key of [
      "common.retry",
      "providers.loadFailed",
      "providers.listLoadFailed",
      "providers.notFound",
      "providers.syncRoutesPartial",
      "providers.structuredOutput",
    ]) {
      const count = (i18n.match(new RegExp(`"${key.replace(/\./g, "\\.")}"`, "g")) ?? []).length;
      expect(count, key).toBe(2); // en + vi
    }
  });
});

describe("/api/admin/config resilience (dashboard boot)", () => {
  it("returns JSON, not an opaque failure, when building the payload throws", async () => {
    const { default: app } = await import("@/index");
    const { invalidateCache, mutateAdminConfig } = await import("@/admin/store");
    const kvStore: Record<string, string> = {};
    const env = {
      AUTH_TOKEN: "t",
      OMNI_KEYS: {
        get: async (k: string) => kvStore[k] ?? null,
        put: async (k: string, v: string) => {
          kvStore[k] = v;
        },
        delete: async (k: string) => {
          delete kvStore[k];
        },
      },
      OMNI_CACHE: { get: async () => null, put: async () => {} },
    } as never;
    await mutateAdminConfig(env, (cfg) => {
      (cfg.providerStates as any)["cloudflare-ai"] = null;
      (cfg.customProviders as any).broken = null;
    });
    invalidateCache();
    const res = await app.request("/api/admin/config", { headers: { Authorization: "Bearer t" } }, env);
    const text = await res.text();
    expect(() => JSON.parse(text)).not.toThrow();
    // A dead custom-provider row is skipped; the built-in list still renders.
    expect(res.status).toBe(200);
    expect(text).toContain("cloudflare-ai");
  });
});
