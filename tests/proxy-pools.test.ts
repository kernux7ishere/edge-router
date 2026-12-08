import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import {
  getAdminConfig,
  getStoredProviderCredentials,
  invalidateCache,
  mutateAdminConfig,
  setStoredProviderCredentials,
  type AdminConfig,
  type ProxyPool,
} from "@/admin/store";
import { resolveRequestProxy, __resetProxyRotationForTests } from "@/routing/proxyResolver";
import {
  encodeRelayProxy,
  isValidUpstreamProxyUrl,
  proxiedFetch,
  RELAY_PROXY_HEADER,
} from "@/config/upstreamProxy";
import { executeOpenAICompatible } from "@/adapters/openai-compatible";
import type { EnvBindings } from "@/types/provider";

const RELAY = "https://relay.example.com/?url={url}";

function createMockEnv(): { env: EnvBindings; kvStore: Record<string, string> } {
  const kvStore: Record<string, string> = {};
  const env: EnvBindings = {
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
  fetch: async () => new Response("<html>SPA</html>", { status: 200, headers: { "Content-Type": "text/html" } }),
  } as unknown as Fetcher,
  };
  return { env, kvStore };
}

const authHeaders = {
  Authorization: "Bearer master-secret-1234",
  "Content-Type": "application/json",
};

const RESIDENTIAL = "socks5h://user:p%40ss@proxy.example.net:1080";

function pool(overrides: Partial<ProxyPool> = {}): ProxyPool {
  return {
  id: "pool_a",
  name: "Residential",
  enabled: true,
  entries: [
  { id: "e1", url: "http://10.0.0.1:8080", enabled: true },
  { id: "e2", url: RESIDENTIAL, enabled: true },
  ],
  ...overrides,
  };
}

async function setupConfig(env: EnvBindings, mutator: (cfg: AdminConfig) => void) {
  invalidateCache();
  await mutateAdminConfig(env, (cfg) => {
  cfg.gatewaySettings = { ...(cfg.gatewaySettings || {}), proxyRelayUrl: RELAY };
  mutator(cfg);
  });
}

describe("proxy pool URL helpers", () => {
  it("validates http(s) and socks5(h) proxy URLs with credentials", () => {
  expect(isValidUpstreamProxyUrl(RESIDENTIAL)).toBe(true);
  expect(isValidUpstreamProxyUrl("http://user:pass@host:8080")).toBe(true);
  expect(isValidUpstreamProxyUrl("https://host:443")).toBe(true);
  expect(isValidUpstreamProxyUrl("socks5://127.0.0.1:1080")).toBe(true);
  expect(isValidUpstreamProxyUrl("ftp://host:21")).toBe(false);
  expect(isValidUpstreamProxyUrl("host:1080")).toBe(false);
  expect(isValidUpstreamProxyUrl("")).toBe(true);
  });

  it("base64url-encodes the proxy and forwards it via x-relay-proxy", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  vi.stubGlobal(
  "fetch",
  vi.fn(async (url: string, init?: RequestInit) => {
  calls.push({ url, init });
  return new Response("ok", { status: 200 });
  }),
  );

  await proxiedFetch("https://api.example.com/v1/chat", { method: "POST" }, RELAY, RESIDENTIAL);

  const headers = new Headers(calls[0].init?.headers);
  const encoded = headers.get(RELAY_PROXY_HEADER);
  expect(encoded).toBeTruthy();
  expect(encoded).not.toMatch(/[+/=]/);
  expect(Buffer.from(encoded!, "base64url").toString("utf8")).toBe(RESIDENTIAL);
  });

  it("passes init untouched when no upstream proxy is set", async () => {
  const calls: Array<{ init?: RequestInit }> = [];
  vi.stubGlobal(
  "fetch",
  vi.fn(async (_url: string, init?: RequestInit) => {
  calls.push({ init });
  return new Response("ok", { status: 200 });
  }),
  );
  const init: RequestInit = { method: "POST", body: "{}" };
  await proxiedFetch("https://api.example.com", init, RELAY);
  // Identity matters: some runtimes inspect the raw init object.
  expect(calls[0].init).toBe(init);
  expect(new Headers(calls[0].init?.headers).has(RELAY_PROXY_HEADER)).toBe(false);
  });
});

describe("proxy resolution precedence", () => {
  beforeEach(() => {
  __resetProxyRotationForTests();
  });

  it("stays direct when nothing is configured (proxies off by default)", () => {
  expect(resolveRequestProxy({ gatewaySettings: {} }, "gemini")).toEqual({});
  expect(
  resolveRequestProxy({ gatewaySettings: { proxyRelayUrl: RELAY } }, "gemini"),
  ).toEqual({});
  });

  it("uses the provider assignment through the relay", () => {
  const cfg = {
  gatewaySettings: { proxyRelayUrl: RELAY },
  proxyPools: { pool_a: pool() },
  proxyAssignments: { gemini: { poolId: "pool_a", strategy: "round-robin" as const } },
  };
  const resolved = resolveRequestProxy(cfg, "gemini");
  expect(resolved.relayUrl).toBe(RELAY);
  expect(resolved.upstreamProxyUrl).toBe("http://10.0.0.1:8080");
  expect(resolved.poolId).toBe("pool_a");
  });

  it("rotates round-robin and keeps the first entry when strategy is none", () => {
  const cfg = {
  gatewaySettings: { proxyRelayUrl: RELAY },
  proxyPools: { pool_a: pool() },
  proxyAssignments: { gemini: { poolId: "pool_a", strategy: "round-robin" as const } },
  };
  const first = resolveRequestProxy(cfg, "gemini").upstreamProxyUrl;
  const second = resolveRequestProxy(cfg, "gemini").upstreamProxyUrl;
  const third = resolveRequestProxy(cfg, "gemini").upstreamProxyUrl;
  expect(first).toBe("http://10.0.0.1:8080");
  expect(second).toBe(RESIDENTIAL);
  expect(third).toBe(first);

  const single = { ...cfg, proxyAssignments: { gemini: { poolId: "pool_a", strategy: "none" as const } } };
  expect(resolveRequestProxy(single, "gemini").upstreamProxyUrl).toBe("http://10.0.0.1:8080");
  expect(resolveRequestProxy(single, "gemini").upstreamProxyUrl).toBe("http://10.0.0.1:8080");
  });

  it("lets a connection override the provider assignment or force direct", () => {
  const cfg = {
  gatewaySettings: { proxyRelayUrl: RELAY },
  proxyPools: { pool_a: pool(), pool_b: pool({ id: "pool_b", entries: [{ id: "b1", url: "http://10.9.9.9:3128", enabled: true }] }) },
  proxyAssignments: { gemini: { poolId: "pool_a", strategy: "none" as const } },
  };

  expect(resolveRequestProxy(cfg, "gemini", { proxyPoolId: "pool_b" }).upstreamProxyUrl).toBe(
  "http://10.9.9.9:3128",
  );
  expect(resolveRequestProxy(cfg, "gemini", { proxyPoolId: "none" })).toEqual({});
  expect(resolveRequestProxy(cfg, "gemini", { proxyPoolId: undefined }).upstreamProxyUrl).toBe(
  "http://10.0.0.1:8080",
  );
  });

  it("defaults an unassigned connection pool to round-robin", () => {
  const cfg = {
  gatewaySettings: { proxyRelayUrl: RELAY },
  proxyPools: { pool_a: pool() },
  proxyAssignments: {},
  };
  const first = resolveRequestProxy(cfg, "gemini", { proxyPoolId: "pool_a" }).upstreamProxyUrl;
  const second = resolveRequestProxy(cfg, "gemini", { proxyPoolId: "pool_a" }).upstreamProxyUrl;
  expect(first).toBe("http://10.0.0.1:8080");
  expect(second).toBe(RESIDENTIAL);
  });

  it("ignores disabled pools and missing relays", () => {
  const disabled = {
  gatewaySettings: { proxyRelayUrl: RELAY },
  proxyPools: { pool_a: pool({ enabled: false }) },
  proxyAssignments: { gemini: { poolId: "pool_a", strategy: "none" as const } },
  };
  expect(resolveRequestProxy(disabled, "gemini")).toEqual({});

  const noRelay = {
  gatewaySettings: {},
  proxyPools: { pool_a: pool() },
  proxyAssignments: { gemini: { poolId: "pool_a", strategy: "none" as const } },
  };
  expect(resolveRequestProxy(noRelay, "gemini")).toEqual({});
  });
});

describe("provider adapter forwards the upstream proxy", () => {
  afterEach(() => {
  vi.unstubAllGlobals();
  });

  it("sends x-relay-proxy on Gemini calls", async () => {
  const seen: Array<{ url: string; headers: Headers }> = [];
  vi.stubGlobal(
  "fetch",
  vi.fn(async (url: string, init?: RequestInit) => {
  seen.push({ url, headers: new Headers(init?.headers) });
  return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }), {
  status: 200,
  headers: { "Content-Type": "application/json" },
  });
  }),
  );

  await executeOpenAICompatible(
  { model: "gemini-2.5-flash", messages: [{ role: "user", content: "hi" }] },
  "gemini",
  "AIzaExampleKey",
  "gemini-2.5-flash",
  undefined,
  undefined,
  undefined,
  RELAY,
  RESIDENTIAL,
  );

  expect(seen).toHaveLength(1);
  expect(seen[0].url).toContain("https://relay.example.com/?url=");
  const header = seen[0].headers.get(RELAY_PROXY_HEADER)!;
  expect(Buffer.from(header, "base64url").toString("utf8")).toBe(RESIDENTIAL);
  });
});

describe("admin proxy pool API", () => {
  beforeEach(() => {
  invalidateCache();
  __resetProxyRotationForTests();
  });

  afterEach(() => {
  vi.unstubAllGlobals();
  });

  it("creates, masks, updates, assigns and deletes pools", async () => {
  const { env, kvStore } = createMockEnv();

  const invalid = await app.request(
  "/api/admin/proxy-pools",
  { method: "POST", headers: authHeaders, body: JSON.stringify({ name: "Bad", entries: [{ url: "ftp://x" }] }) },
  env,
  );
  expect(invalid.status).toBe(400);

  const create = await app.request(
  "/api/admin/proxy-pools",
  {
  method: "POST",
  headers: authHeaders,
  body: JSON.stringify({
  name: "Residential VPS",
  enabled: true,
  entries: [
  { url: "http://user:secret@203.0.113.10:8080", label: "HTTP" },
  { url: RESIDENTIAL, label: "SOCKS" },
  ],
  }),
  },
  env,
  );
  expect(create.status).toBe(200);
  const created = (await create.json()) as { pool: ProxyPool };
  expect(created.pool.id).toBeTruthy();
  expect(created.pool.entries).toHaveLength(2);

  const stored = JSON.parse(kvStore["admin:config"]) as AdminConfig;
  expect(stored.proxyPools![created.pool.id].entries[0].url).toBe("http://user:secret@203.0.113.10:8080");

  const list = await app.request("/api/admin/proxy-pools", { headers: authHeaders }, env);
  const listed = (await list.json()) as { pools: Array<ProxyPool & { entries: Array<Record<string, unknown>> }> };
  const maskedEntry = listed.pools[0].entries[0] as unknown as { url: string; hasCredentials: boolean };
  expect(maskedEntry.url).not.toContain("secret");
  expect(maskedEntry.url).toContain("***");
  expect(maskedEntry.hasCredentials).toBe(true);

  // Config mirrors the same masked shape.
  const config = await app.request("/api/admin/config", { headers: authHeaders }, env);
  const cfgBody = (await config.json()) as { proxyPools: Array<ProxyPool>; proxyRelayUrl: string };
  expect(cfgBody.proxyPools).toHaveLength(1);
  expect(cfgBody.proxyPools[0].entries[0].url).not.toContain("secret");

  // Editing keeps the stored credential when the masked URL comes back.
  const update = await app.request(
  `/api/admin/proxy-pools/${created.pool.id}`,
  {
  method: "PUT",
  headers: authHeaders,
  body: JSON.stringify({
  name: "Residential VPS",
  enabled: true,
  entries: listed.pools[0].entries.map((entry, idx) => ({
  id: (entry as { id: string }).id,
  url: (entry as { url: string }).url,
  label: idx === 0 ? "Renamed" : "SOCKS",
  enabled: true,
  })),
  }),
  },
  env,
  );
  expect(update.status).toBe(200);
  const afterUpdate = JSON.parse(kvStore["admin:config"]) as AdminConfig;
  expect(afterUpdate.proxyPools![created.pool.id].entries[0].url).toBe("http://user:secret@203.0.113.10:8080");

  const assign = await app.request(
  "/api/admin/providers/gemini/proxy-assignment",
  {
  method: "POST",
  headers: authHeaders,
  body: JSON.stringify({ poolId: created.pool.id, strategy: "random" }),
  },
  env,
  );
  expect(assign.status).toBe(200);
  expect(await assign.json()).toMatchObject({
  assignment: { poolId: created.pool.id, strategy: "random" },
  });

  const missing = await app.request(
  "/api/admin/providers/openai/proxy-assignment",
  { method: "POST", headers: authHeaders, body: JSON.stringify({ poolId: "pool_missing" }) },
  env,
  );
  expect(missing.status).toBe(404);

  const otherProvider = await app.request(
  "/api/admin/config",
  { headers: authHeaders },
  env,
  );
  const otherBody = (await otherProvider.json()) as { proxyAssignments: Record<string, unknown> };
  expect(otherBody.proxyAssignments.gemini).toBeTruthy();
  expect(otherBody.proxyAssignments.openai).toBeUndefined();

  const del = await app.request(
  `/api/admin/proxy-pools/${created.pool.id}`,
  { method: "DELETE", headers: authHeaders },
  env,
  );
  expect(del.status).toBe(200);

  const finalCfg = JSON.parse(kvStore["admin:config"]) as AdminConfig;
  expect(finalCfg.proxyPools?.[created.pool.id]).toBeUndefined();
  expect(finalCfg.proxyAssignments?.gemini).toBeUndefined();
  });

  it("saves the global relay URL", async () => {
  const { env } = createMockEnv();
  const invalid = await app.request(
  "/api/admin/proxy-relay",
  { method: "POST", headers: authHeaders, body: JSON.stringify({ relayUrl: "nope" }) },
  env,
  );
  expect(invalid.status).toBe(400);

  const save = await app.request(
  "/api/admin/proxy-relay",
  { method: "POST", headers: authHeaders, body: JSON.stringify({ relayUrl: RELAY }) },
  env,
  );
  expect(save.status).toBe(200);
  expect(await save.json()).toMatchObject({ ok: true, relayUrl: RELAY });

  const settings = await app.request("/api/admin/settings", { headers: authHeaders }, env);
  expect(await settings.json()).toMatchObject({ settings: { proxyRelayUrl: RELAY } });
  });

  it("stores a per-connection pool override and exposes it on /config", async () => {
  const { env } = createMockEnv();
  invalidateCache();
  await setStoredProviderCredentials(env, "gemini", [
  { apiKey: "AIzaOne", name: "Brick" },
  { apiKey: "AIzaTwo", name: "Arch" },
  ]);
  const [first] = await getStoredProviderCredentials(env, "gemini");

  const patch = await app.request(
  "/api/admin/providers/gemini/keys",
  {
  method: "PATCH",
  headers: authHeaders,
  body: JSON.stringify({ id: first.id, index: 0, proxyPoolId: "none" }),
  },
  env,
  );
  expect(patch.status).toBe(200);
  const patched = (await patch.json()) as { credentials: Array<{ name: string; proxyPoolId?: string }> };
  expect(patched.credentials.find((c) => c.name === "Brick")?.proxyPoolId).toBe("none");

  const config = await app.request("/api/admin/config", { headers: authHeaders }, env);
  const cfgBody = (await config.json()) as {
  providers: Array<{ id: string; credentials: Array<{ name: string; proxyPoolId?: string }> }>;
  };
  const gemini = cfgBody.providers.find((p) => p.id === "gemini")!;
  expect(gemini.credentials.find((c) => c.name === "Brick")?.proxyPoolId).toBe("none");
  expect(gemini.credentials.find((c) => c.name === "Arch")?.proxyPoolId).toBeUndefined();

  // Clearing the override restores inheritance.
  await app.request(
  "/api/admin/providers/gemini/keys",
  { method: "PATCH", headers: authHeaders, body: JSON.stringify({ id: first.id, index: 0, proxyPoolId: "" }) },
  env,
  );
  const cleared = await getStoredProviderCredentials(env, "gemini");
  expect(cleared.find((c) => c.name === "Brick")?.proxyPoolId).toBeUndefined();
  });
});

describe("relay header encoding round-trip", () => {
  it("encodes unicode credentials safely", () => {
  const proxy = "socks5://usér:pässwörd@host:1080";
  const encoded = encodeRelayProxy(proxy);
  expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
  expect(Buffer.from(encoded, "base64url").toString("utf8")).toBe(proxy);
  });
});

describe("sticky upstream proxies for service-binding egress", () => {
  it("returns an upstream proxy without a relay when allowed", () => {
  const cfg = {
  proxyPools: { pool_a: pool() },
  proxyAssignments: { antigravity: { poolId: "pool_a", strategy: "round-robin" as const } },
  };
  const first = resolveRequestProxy(cfg, "antigravity", undefined, { allowNoRelay: true });
  expect(first.relayUrl).toBeUndefined();
  expect(first.upstreamProxyUrl).toBe("http://10.0.0.1:8080");
  });

  it("pins one account to one pool entry regardless of strategy", () => {
  const cfg = {
  proxyPools: { pool_a: pool() },
  proxyAssignments: { antigravity: { poolId: "pool_a", strategy: "round-robin" as const } },
  };
  const account = { apiKey: "refresh-token-account-1" };
  const picks = Array.from({ length: 6 }, () =>
  resolveRequestProxy(cfg, "antigravity", account, {
  allowNoRelay: true,
  stickyKey: account.apiKey,
  }).upstreamProxyUrl,
  );
  expect(new Set(picks).size).toBe(1);
  });

  it("still requires a relay for providers that cannot dial proxies", () => {
  const cfg = {
  proxyPools: { pool_a: pool() },
  proxyAssignments: { gemini: { poolId: "pool_a", strategy: "none" as const } },
  };
  expect(resolveRequestProxy(cfg, "gemini")).toEqual({});
  });
});

describe("P2-22: editing a pool never wipes stored credentials", () => {
  beforeEach(() => {
    invalidateCache();
  });

  const auth = { Authorization: "Bearer master-secret-1234", "Content-Type": "application/json" };
  async function createWithCredentials(env: EnvBindings) {
    const res = await app.request(
      "/api/admin/proxy-pools",
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          name: "cred",
          entries: [{ id: "e1", url: "socks5h://user:secret@proxy.example:1080", enabled: true }],
        }),
      },
      env,
    );
    return ((await res.json()) as any).pool;
  }
  /** The stored pool as written to KV (the store is what must stay intact). */
  async function storedPool(env: EnvBindings, id: string) {
    return (await getAdminConfig(env)).proxyPools?.[id];
  }

  it("keeps the stored URL when a saved entry is resent unchanged (masked or cleared)", async () => {
    const { env } = createMockEnv();
    const pool = await createWithCredentials(env);
    const before = await storedPool(env, pool.id);
    const stored = before?.entries?.[0]?.url;
    expect(stored).toBe("socks5h://user:secret@proxy.example:1080");

    // The row was edited without touching the URL: the form sends the masked
    // text (or an empty field) and a new label.
    for (const resentUrl of ["", "socks5h://***:***@proxy.example:1080"]) {
      const res = await app.request(
        `/api/admin/proxy-pools/${pool.id}`,
        {
          method: "PUT",
          headers: auth,
          body: JSON.stringify({ name: "renamed", entries: [{ id: "e1", url: resentUrl, label: "L", enabled: true }] }),
        },
        env,
      );
      expect(res.status, resentUrl).toBe(200);
      invalidateCache();
      const saved = (await storedPool(env, pool.id))!;
      expect(saved.entries[0].url, resentUrl).toBe("socks5h://user:secret@proxy.example:1080");
      expect(saved.name).toBe("renamed");
    }
  });

  it("accepts a real new URL and rejects a malformed one", async () => {
    const { env } = createMockEnv();
    const pool = await createWithCredentials(env);
    const bad = await app.request(
      `/api/admin/proxy-pools/${pool.id}`,
      {
        method: "PUT",
        headers: auth,
        body: JSON.stringify({ name: "cred", entries: [{ id: "e1", url: "ftp://nope", enabled: true }] }),
      },
      env,
    );
    expect(bad.status, await bad.clone().text()).toBe(400);
    const ok = await app.request(
      `/api/admin/proxy-pools/${pool.id}`,
      {
        method: "PUT",
        headers: auth,
        body: JSON.stringify({ name: "cred", entries: [{ id: "e1", url: "socks5h://user:newpass@proxy2.example:1080", enabled: true }] }),
      },
      env,
    );
    expect(ok.status).toBe(200);
    invalidateCache();
    expect((await storedPool(env, pool.id))?.entries[0].url).toBe("socks5h://user:newpass@proxy2.example:1080");
  });

  it("GET still masks the URL", async () => {
    const { env } = createMockEnv();
    await createWithCredentials(env);
    const res = await app.request("/api/admin/proxy-pools", { headers: auth }, env);
    const body = (await res.json()) as any;
    expect(body.pools[0].entries[0].url).toContain("***");
    expect(body.pools[0].entries[0].url).not.toContain("secret");
  });
});
