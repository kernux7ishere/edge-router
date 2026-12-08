import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import { invalidateCache, mutateAdminConfig } from "@/admin/store";
import type { EnvBindings } from "@/types/provider";
import { resolveRequestProxy, __resetProxyRotationForTests } from "@/routing/proxyResolver";
import type { AdminConfig, ProxyPool } from "@/admin/store";

/**
 * Per-pool relay URL (brief: RELAY-PER-POOL). A relay sits next to the pool it
 * serves (three pools in three regions), so `pool.relayUrl` wins over the
 * provider relay and the global default — and a pool rebuild must keep it.
 */

const GLOBAL_RELAY = "https://relay-global.example.com/?url={url}";
const PROVIDER_RELAY = "https://relay-provider.example.com/?url={url}";
const POOL_RELAY = "https://relay-syd.example.com/?url={url}";
const RELAY_PROXY_HEADER = "x-relay-proxy";

const MASTER = "master-relay-pool-1234";
const master = { Authorization: `Bearer ${MASTER}`, "Content-Type": "application/json" };

beforeEach(() => {
  invalidateCache();
  __resetProxyRotationForTests();
});
afterEach(() => vi.unstubAllGlobals());

function pool(overrides: Partial<ProxyPool> = {}): ProxyPool {
  return {
    id: "pool_a",
    name: "Residential",
    enabled: true,
    entries: [{ id: "e1", url: "http://10.0.0.1:8080", enabled: true }],
    ...overrides,
  };
}

function cfgWith(overrides: Partial<AdminConfig> = {}): Pick<AdminConfig, "providerProxyUrls" | "proxyPools" | "proxyAssignments" | "gatewaySettings"> {
  return {
    gatewaySettings: { proxyRelayUrl: GLOBAL_RELAY },
    providerProxyUrls: { gemini: PROVIDER_RELAY },
    proxyPools: { pool_a: pool({ relayUrl: POOL_RELAY }) },
    proxyAssignments: { gemini: { poolId: "pool_a", strategy: "round-robin" } },
    ...overrides,
  };
}

function mockEnv() {
  const data = new Map<string, string>();
  const get = async (k: string | string[]) =>
    Array.isArray(k) ? new Map(k.map((x) => [x, data.get(x) ?? null])) : (data.get(k) ?? null);
  const env = {
    AUTH_TOKEN: MASTER,
    OMNI_KEYS: {
      get,
      put: async (k: string, v: string) => {
        data.set(k, v);
      },
      delete: async (k: string) => {
        data.delete(k);
      },
    } as unknown as KVNamespace,
    OMNI_CACHE: {
      get,
      put: async (k: string, v: string) => {
        data.set(`cache:${k}`, v);
      },
      delete: async () => {},
      list: async () => ({ keys: [], list_complete: true, cursor: undefined }),
    } as unknown as KVNamespace,
  } as unknown as EnvBindings;
  return { env, data };
}

describe("relay precedence (pool → provider → global)", () => {
  it("the pool's own relay wins over the provider and global relays", () => {
    const resolved = resolveRequestProxy(cfgWith(), "gemini");
    expect(resolved.relayUrl).toBe(POOL_RELAY);
    expect(resolved.upstreamProxyUrl).toBe("http://10.0.0.1:8080");
  });

  it("an empty pool relay falls back to the provider relay, then the global one", () => {
    const withProvider = resolveRequestProxy(
      cfgWith({ proxyPools: { pool_a: pool() } }),
      "gemini",
    );
    expect(withProvider.relayUrl).toBe(PROVIDER_RELAY);
    const withGlobal = resolveRequestProxy(
      cfgWith({ proxyPools: { pool_a: pool() }, providerProxyUrls: {} }),
      "gemini",
    );
    expect(withGlobal.relayUrl).toBe(GLOBAL_RELAY);
  });

  it("a pool relay is used even when neither a provider nor a global relay exists", () => {
    const resolved = resolveRequestProxy(
      cfgWith({ providerProxyUrls: {}, gatewaySettings: {} }),
      "gemini",
    );
    expect(resolved.relayUrl).toBe(POOL_RELAY);
    expect(resolved.upstreamProxyUrl).toBe("http://10.0.0.1:8080");
  });

  it("a connection override picks that pool's relay too", () => {
    const resolved = resolveRequestProxy(
      cfgWith({
        proxyPools: {
          pool_a: pool({ relayUrl: POOL_RELAY }),
          pool_b: pool({ id: "pool_b", relayUrl: "https://relay-hk.example.com/?url={url}" }),
        },
      }),
      "gemini",
      { proxyPoolId: "pool_b" },
    );
    expect(resolved.relayUrl).toBe("https://relay-hk.example.com/?url={url}");
  });
});

describe("POST /api/admin/proxy-pools relay URL", () => {
  it("rejects a malformed relay URL with a 400", async () => {
    const { env } = mockEnv();
    const res = await app.request(
      "/api/admin/proxy-pools",
      {
        method: "POST",
        headers: master,
        body: JSON.stringify({ name: "bad", entries: [], relayUrl: "not a url" }),
      },
      env,
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.message).toContain("Invalid relay URL");
  });

  it("saves relayUrl and keeps it after a toggle", async () => {
    const { env } = mockEnv();
    const created = await app.request(
      "/api/admin/proxy-pools",
      { method: "POST", headers: master, body: JSON.stringify({ name: "syd", entries: [], relayUrl: POOL_RELAY }) },
      env,
    );
    expect(created.status).toBe(200);
    const { pool: saved } = (await created.json()) as any;
    expect(saved.relayUrl).toBe(POOL_RELAY);

    const toggled = await app.request(
      `/api/admin/proxy-pools/${saved.id}/toggle`,
      { method: "POST", headers: master, body: JSON.stringify({ enabled: false }) },
      env,
    );
    expect(toggled.status).toBe(200);
    const { pool: after } = (await toggled.json()) as any;
    expect(after.enabled).toBe(false);
    // Rebuilding a pool must carry the relay through.
    expect(after.relayUrl).toBe(POOL_RELAY);
  });

  it("an update can clear the relay URL", async () => {
    const { env } = mockEnv();
    const created = await (await app.request(
      "/api/admin/proxy-pools",
      { method: "POST", headers: master, body: JSON.stringify({ name: "syd", entries: [], relayUrl: POOL_RELAY }) },
      env,
    )).json() as any;
    const updated = await app.request(
      `/api/admin/proxy-pools/${created.pool.id}`,
      { method: "PUT", headers: master, body: JSON.stringify({ name: "syd", entries: [], relayUrl: "" }) },
      env,
    );
    expect(updated.status).toBe(200);
    expect(((await updated.json()) as any).pool.relayUrl).toBeUndefined();
  });

  it("GET lists each pool with its relay URL", async () => {
    const { env } = mockEnv();
    await mutateAdminConfig(env, (cfg) => {
      cfg.proxyPools = { p1: { ...pool({ relayUrl: POOL_RELAY }) } };
    });
    const res = await app.request("/api/admin/proxy-pools", { headers: master }, env);
    const body = (await res.json()) as any;
    expect(body.pools.find((p: any) => p.id === "pool_a").relayUrl).toBe(POOL_RELAY);
  });
});

describe("the relay used for a real forward", () => {
  it("targets the pool relay and sends the upstream proxy header", async () => {
    const { env } = mockEnv();
    await mutateAdminConfig(env, (cfg) => {
      cfg.gatewaySettings = { proxyRelayUrl: GLOBAL_RELAY };
      cfg.proxyPools = { p1: { ...pool({ relayUrl: POOL_RELAY, entries: [{ id: "e1", url: "http://127.0.0.1:1", enabled: true }] }) } };
      cfg.proxyAssignments = { groq: { poolId: "p1", strategy: "round-robin" } };
    });
    const calls: Array<{ url: string; header: string | null }> = [];
    vi.stubGlobal("fetch", async (input: any, init?: any) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      calls.push({ url: req.url, header: req.headers.get(RELAY_PROXY_HEADER) });
      return new Response(JSON.stringify({ choices: [] }), { headers: { "Content-Type": "application/json" } });
    });
    const { executeProviderRequest } = await import("@/adapters/dispatch");
    const { resolveRequestProxy } = await import("@/routing/proxyResolver");
    const cfg = await import("@/admin/store").then((m) => m.getAdminConfig(env));
    const proxy = resolveRequestProxy(cfg, "groq");
    expect(proxy.relayUrl).toBe(POOL_RELAY);
    await executeProviderRequest({
      request: { model: "groq/x", messages: [] } as any,
      env,
      providerId: "groq",
      apiKey: "k",
      modelName: "llama-3.3-70b-versatile",
      proxyUrl: proxy.relayUrl,
      upstreamProxyUrl: proxy.upstreamProxyUrl,
    });
    expect(calls[0].url).toContain("relay-syd.example.com");
    expect(calls[0].header).toBeTruthy();
  });
});
