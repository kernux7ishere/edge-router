import { beforeEach, describe, expect, it } from "vitest";
import app from "@/index";
import { invalidateCache, mutateAdminConfig } from "@/admin/store";
import { resetRouteCaches } from "@/models/routeCache";
import type { EnvBindings } from "@/types/provider";

/**
 * A provider present in the catalog but absent from /v1/models is a sync that
 * stopped before its last page. POST /models/resync walks every page in one
 * call, and /models/sync/status reports per-provider coverage so the gap is
 * visible instead of guessed.
 */

const MASTER = "master-resync";
const auth = { Authorization: `Bearer ${MASTER}`, "Content-Type": "application/json" };

beforeEach(() => {
  invalidateCache();
  resetRouteCaches();
});

function envWithProviders() {
  const data = new Map<string, string>();
  const get = async (k: string | string[]) =>
    Array.isArray(k) ? new Map(k.map((x) => [x, data.get(x) ?? null])) : (data.get(k) ?? null);
  const kv = {
    get,
    put: async (k: string, v: string) => {
      data.set(k, v);
    },
    delete: async (k: string) => {
      data.delete(k);
    },
    list: async ({ prefix }: { prefix: string }) => ({
      keys: [...data.keys()].filter((n) => n.startsWith(prefix)).map((name) => ({ name })),
      list_complete: true,
      cursor: undefined,
    }),
  };
  const env = {
    AUTH_TOKEN: MASTER,
    GEMINI_API_KEY: "gemini-env",
    GROQ_API_KEY: "groq-env",
    OMNI_KEYS: kv,
    OMNI_CACHE: kv,
  } as unknown as EnvBindings;
  return { env, data };
}

describe("POST /api/admin/models/resync", () => {
  it("compiles every page in one call and marks the store synced", async () => {
    const { env } = envWithProviders();
    await mutateAdminConfig(env, (cfg) => {
      cfg.providerStates = { gemini: { enabled: true }, groq: { enabled: true } };
    });
    invalidateCache();
    const res = await app.request("/api/admin/models/resync", { method: "POST", headers: auth, body: "{}" }, env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.ok).toBe(true);
    expect(body.synced).toBe(true);
    expect(body.processed).toBeGreaterThan(30);
    expect(body.pages).toBeGreaterThan(1);
  });

  it("sync/status reports per-provider coverage", async () => {
    const { env } = envWithProviders();
    await mutateAdminConfig(env, (cfg) => {
      cfg.providerStates = { gemini: { enabled: true } };
    });
    invalidateCache();
    await app.request("/api/admin/models/resync", { method: "POST", headers: auth, body: "{}" }, env);
    const res = await app.request("/api/admin/models/sync/status", { headers: auth }, env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    const gemini = body.coverage.find((row: any) => row.provider === "gemini");
    expect(gemini).toBeDefined();
    expect(gemini.enabled).toBeGreaterThan(0);
    expect(gemini.routes).toBeGreaterThan(0);
    expect(body.providers).toContain("gemini");
  });
});
