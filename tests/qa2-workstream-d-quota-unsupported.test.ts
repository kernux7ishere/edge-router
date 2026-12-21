import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import { invalidateCache, setStoredProviderCredentials } from "@/admin/store";
import { PROVIDER_REGISTRY } from "@/config/providers";
import type { EnvBindings } from "@/types/provider";

/**
 * Workstream D / Bug 25 regression:
 * The admin quota tracker main list must only include providers that expose
 * quota data; connected-but-unsupported providers go into `unsupported`.
 */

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
    ASSETS: {
      fetch: async () =>
        new Response("<html>SPA</html>", {
          status: 200,
          headers: { "Content-Type": "text/html" },
        }),
    } as unknown as Fetcher,
  };
}

const authHeaders = {
  Authorization: "Bearer master-secret-1234",
  "Content-Type": "application/json",
};

interface QuotaListBody {
  ok: boolean;
  connections: Array<{ provider: string; name: string; quotaSupported: boolean }>;
  unsupported: Array<{ provider: string; name: string; quotaSupported: boolean }>;
}

describe("Quota tracker — Bug 25: only quota-capable connections in main list", () => {
  beforeEach(() => {
    invalidateCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("splits supported (deepseek) from unsupported (gemini) connections", async () => {
    const env = createMockEnv();

    // Sanity: the two providers are on opposite sides of the quota support set.
    expect(Boolean(PROVIDER_REGISTRY.deepseek)).toBe(true);
    expect(Boolean(PROVIDER_REGISTRY.gemini)).toBe(true);

    // Store credentials directly (same pattern as tests/qa-20261201.test.ts),
    // avoiding the shared, process-wide admin config cache.
    await setStoredProviderCredentials(env, "deepseek", [
      { name: "DS Main", apiKey: "sk-ds-ws-d-1234", priority: 1 },
    ]);
    await setStoredProviderCredentials(env, "gemini", [
      { name: "Gemini Main", apiKey: "AIza-ws-d-test-5678", priority: 1 },
    ]);

    const listRes = await app.request("/api/admin/quotas", { headers: authHeaders }, env);
    expect(listRes.status).toBe(200);
    const body = (await listRes.json()) as QuotaListBody;

    // Existing field is preserved and holds only quota-capable connections.
    expect(Array.isArray(body.connections)).toBe(true);
    expect(body.connections.some((c) => c.provider === "deepseek" && c.name === "DS Main")).toBe(
      true
    );
    expect(body.connections.some((c) => c.provider === "gemini")).toBe(false);
    expect(body.connections.every((c) => c.quotaSupported === true)).toBe(true);

    // New field surfaces the connected-but-unsupported connection.
    expect(Array.isArray(body.unsupported)).toBe(true);
    expect(body.unsupported.some((c) => c.provider === "gemini" && c.name === "Gemini Main")).toBe(
      true
    );
    expect(body.unsupported.some((c) => c.provider === "deepseek")).toBe(false);
    expect(body.unsupported.every((c) => c.quotaSupported === false)).toBe(true);

    // Connecting gemini must not revive the generic /models probe guessing path:
    // nothing in the main list is an unsupported provider.
    for (const conn of body.connections) {
      expect(conn.provider).not.toBe("gemini");
    }
  });
});

describe("partitionQuotaConnections", () => {
  it("keeps QUOTA_SUPPORTED_PROVIDERS in the main grid even with 0 rows and demotes unsupported providers", async () => {
    const { partitionQuotaConnections } = await import("@/admin/quotaTracker");
    const base = {
      connectionId: "c1",
      provider: "deepseek",
      providerName: "DeepSeek",
      index: 0,
      name: "k1",
      maskedKey: "sk-****",
      priority: 1,
      enabled: true,
      authType: "bearer",
      quotaSupported: true,
    };
    const row = { key: "b", name: "Balance", used: 1, total: 100, remainingPercentage: 99, resetAt: null };
    const { supported, unsupported } = partitionQuotaConnections([
      { ...base, connectionId: "ok", quotas: [row] },
      { ...base, connectionId: "empty-supported", provider: "antigravity", providerName: "Antigravity", quotas: [] },
      { ...base, connectionId: "auth", quotas: [], error: "Authentication failed (401)" },
      { ...base, connectionId: "unsupported-gemini", provider: "gemini", providerName: "Gemini", quotas: [], quotaSupported: false, message: "No quota API" },
    ]);
    expect(supported.map((c) => c.connectionId).sort()).toEqual(["auth", "empty-supported", "ok"]);
    expect(unsupported.map((c) => c.connectionId)).toEqual(["unsupported-gemini"]);
  });
});
