import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import { invalidateCache, mutateAdminConfig } from "@/admin/store";
import type { EnvBindings } from "@/types/provider";

/**
 * QA-ROUND3 item 2 — the remaining P0-2 hole: `/v1/search`, `/v1/web/fetch`
 * and MCP `tools/call` ran with no gate (a virtual key could use them outside
 * its allowlist/RPM/budget).
 */

const KEY = "sk-round3-gate";

function createMockEnv() {
  const cache = new Map<string, string>();
  const kvStore = new Map<string, string>();
  /** `list` for one mock store (usage shards, P1-C3). */
  const lister = (store: Map<string, string>) => async ({ prefix }: { prefix: string }) => ({
    keys: [...store.keys()].filter((name) => name.startsWith(prefix)).map((name) => ({ name })),
    list_complete: true,
    cursor: undefined,
  });
  const env = {
    AUTH_TOKEN: "master-secret-1234",
    OMNI_KEYS: {
      get: async (k: string | string[]) =>
        Array.isArray(k) ? new Map(k.map((name) => [name, kvStore.get(name) ?? null])) : (kvStore.get(k) ?? null),
      put: async (k: string, v: string) => {
        kvStore.set(k, v);
      },
      delete: async (k: string) => {
        kvStore.delete(k);
      },
      list: lister(kvStore),
    } as unknown as KVNamespace,
    OMNI_CACHE: {
      get: async (k: string | string[]) =>
        Array.isArray(k) ? new Map(k.map((name) => [name, cache.get(name) ?? null])) : (cache.get(k) ?? null),
      put: async (k: string, v: string) => {
        cache.set(k, v);
      },
      delete: async (k: string) => {
        cache.delete(k);
      },
      list: lister(cache),
    } as unknown as KVNamespace,
  } as unknown as EnvBindings;
  return { env };
}

async function seed(env: EnvBindings, overrides: { rpm?: number; budget?: number } = {}) {
  await mutateAdminConfig(env, (cfg) => {
    cfg.virtualKeys[KEY] = {
      id: KEY,
      name: "gate",
      createdAt: new Date().toISOString(),
      // Unrestricted: these cases check RPM/budget, not the allowlist.
      restricted: false,
      allowedModels: ["*"],
      rpmLimit: overrides.rpm,
      dailyBudgetUsd: overrides.budget,
      totalRequests: 0,
      enabled: true,
    };
  });
  invalidateCache();
}

const key = { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" };

beforeEach(() => invalidateCache());
afterEach(() => vi.unstubAllGlobals());

describe("search / fetch / MCP are behind the virtual-key gate", () => {
  it("a restricted key with an RPM limit cannot burst search", async () => {
    const { env } = createMockEnv();
    await seed(env, { rpm: 1 });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ results: [] }), { status: 200, headers: { "Content-Type": "application/json" } })),
    );
    const first = await app.request("/v1/search", { method: "POST", headers: key, body: JSON.stringify({ query: "x" }) }, env);
    const second = await app.request("/v1/search", { method: "POST", headers: key, body: JSON.stringify({ query: "x" }) }, env);
    expect(second.status).toBe(429);
    expect(first.status).not.toBe(429);
  });

  it("a budget of a previous day's spend refuses search with 402", async () => {
    const { env } = createMockEnv();
    await seed(env, { budget: 1 });
    const day = new Date().toISOString().slice(0, 10);
    const record = JSON.stringify({ promptTokens: 1, completionTokens: 1, totalTokens: 2, estimatedCostUsd: 5, requestCount: 1, lastUpdated: 1 });
    await env.OMNI_CACHE!.put(`usage:${KEY}:day:${day}`, record);
    const res = await app.request("/v1/search", { method: "POST", headers: key, body: JSON.stringify({ query: "x" }) }, env);
    expect(res.status).toBe(402);
  });

  it("web/fetch is refused the same way", async () => {
    const { env } = createMockEnv();
    await seed(env, { rpm: 1 });
    await app.request("/v1/web/fetch", { method: "POST", headers: key, body: JSON.stringify({ url: "https://example.com" }) }, env);
    const second = await app.request("/v1/web/fetch", { method: "POST", headers: key, body: JSON.stringify({ url: "https://example.com" }) }, env);
    expect(second.status).toBe(429);
  });

  it("MCP tools/call is refused once the key's RPM is spent", async () => {
    const { env } = createMockEnv();
    await seed(env, { rpm: 1 });
    await mutateAdminConfig(env, (cfg) => {
      cfg.gatewaySettings = { ...(cfg.gatewaySettings || {}), enableMcpServer: true };
    });
    invalidateCache();
    const call = (id: number) =>
      app.request(
        "/api/mcp/messages",
        {
          method: "POST",
          headers: key,
          body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "list_providers", arguments: {} } }),
        },
        env,
      );
    const first = await call(1);
    const second = await call(2);
    expect(first.status).toBe(200);
    expect(second.status).toBe(429);
  });
});
