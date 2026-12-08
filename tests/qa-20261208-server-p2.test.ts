import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import {
  ADMIN_AUTH_MAX_FAILURES,
  ADMIN_AUTH_WINDOW_MS,
  extractBearer,
  resetAdminAuthLimiter,
} from "@/admin/auth";
import { adminCorsHeaders } from "@/admin/cors";
import {
  flushPendingUsage,
  getUsageSummary,
  loadVirtualKeyCounters,
  recordUsage,
  resetUsageThrottle,
  resetVirtualKeyCounters,
} from "@/routing/costTracker";
import {
  getStoredProviderCredentials,
  invalidateCache,
  mutateAdminConfig,
  setStoredProviderCredentials,
} from "@/admin/store";
import { __resetKeyPoolStateForTests } from "@/routing/keyPool";
import type { EnvBindings } from "@/types/provider";

/**
 * Server P2 items: admin brute-force limiter, `?token=` removal, admin CORS,
 * per-key counters, budget `$0`, delete/probe 404s, combo validation.
 */

interface CtxLike {
  req: {
    header: (name: string) => string | undefined;
    query: (name: string) => string | undefined;
  };
}

function fakeCtx(headers: Record<string, string>, query: Record<string, string> = {}): CtxLike {
  return {
    req: {
      header: (name) => headers[name] ?? headers[name.toLowerCase()],
      query: (name) => query[name],
    },
  };
}

function createMockEnv() {
  const kvStore = new Map<string, string>();
  const cache = new Map<string, string>();
  const cacheList = async ({ prefix }: { prefix: string }) => ({
    keys: [...cache.keys()].filter((name) => name.startsWith(prefix)).map((name) => ({ name })),
    list_complete: true,
    cursor: undefined,
  });
  const env = {
    AUTH_TOKEN: "master-secret-1234",
    OMNI_KEYS: {
      get: async (key: string) => kvStore.get(key) ?? null,
      put: async (key: string, value: string) => {
        kvStore.set(key, value);
      },
      delete: async (key: string) => {
        kvStore.delete(key);
      },
    } as unknown as KVNamespace,
    OMNI_CACHE: {
      // Batch reads return a Map; `list` exposes the usage shards (P1-C3).
      get: async (key: string | string[]) =>
        Array.isArray(key) ? new Map(key.map((name) => [name, cache.get(name) ?? null])) : (cache.get(key) ?? null),
      put: async (key: string, value: string) => {
        cache.set(key, value);
      },
      delete: async (key: string) => {
        cache.delete(key);
      },
      list: cacheList,
    } as unknown as KVNamespace,
    ASSETS: {
      fetch: async () => new Response("<html>SPA</html>", { status: 200 }),
    } as unknown as Fetcher,
  } as unknown as EnvBindings;
  return { env, kvStore, cache };
}

import { adminRouter } from "@/admin/routes";

const auth = { Authorization: "Bearer master-secret-1234", "Content-Type": "application/json" };
const badAuth = { Authorization: "Bearer wrong-token", "Content-Type": "application/json" };

beforeEach(() => {
  invalidateCache();
  resetAdminAuthLimiter();
  resetUsageThrottle();
  resetVirtualKeyCounters();
});

afterEach(async () => {
  resetAdminAuthLimiter();
  resetUsageThrottle();
  resetVirtualKeyCounters();
  await __resetKeyPoolStateForTests();
  invalidateCache();
  vi.useRealTimers();
});

describe("admin brute-force limiter", () => {
  it("answers 429 per IP after 10 failures / 5 min and clears on success", async () => {
    const { env } = createMockEnv();
    const ip = { "CF-Connecting-IP": "203.0.113.9", ...badAuth };
    for (let i = 0; i < ADMIN_AUTH_MAX_FAILURES; i++) {
      const res = await app.request("/api/admin/config", { headers: ip }, env);
      expect(res.status).toBe(401);
    }
    // Blocked even with the correct token: the IP is throttled before check.
    const blocked = await app.request("/api/admin/config", { headers: { ...auth, "CF-Connecting-IP": "203.0.113.9" } }, env);
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(0);
    const body = (await blocked.json()) as { error: { code: string } };
    expect(body.error.code).toBe("admin_auth_rate_limited");

    // Another IP is unaffected.
    const other = await app.request("/api/admin/config", { headers: { ...auth, "CF-Connecting-IP": "203.0.113.10" } }, env);
    expect(other.status).toBe(200);
  });

  it("lifts the block when the failure window has passed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-08T10:00:00Z"));
    const { env } = createMockEnv();
    const ip = { "CF-Connecting-IP": "198.51.100.4", ...badAuth };
    for (let i = 0; i < ADMIN_AUTH_MAX_FAILURES; i++) await app.request("/api/admin/config", { headers: ip }, env);
    expect((await app.request("/api/admin/config", { headers: ip }, env)).status).toBe(429);
    vi.setSystemTime(Date.now() + ADMIN_AUTH_WINDOW_MS + 1);
    const after = await app.request("/api/admin/config", { headers: { ...auth, "CF-Connecting-IP": "198.51.100.4" } }, env);
    expect(after.status).toBe(200);
  });

  it("does not count a successful admin call as a failure", async () => {
    const { env } = createMockEnv();
    const ip = { "CF-Connecting-IP": "198.51.100.5" };
    for (let i = 0; i < ADMIN_AUTH_MAX_FAILURES + 5; i++) {
      expect((await app.request("/api/admin/config", { headers: { ...auth, ...ip } }, env)).status).toBe(200);
    }
  });
});

describe("?token= query parameter", () => {
  it("extractBearer only reads Authorization / x-api-key", () => {
    expect(extractBearer(fakeCtx({ Authorization: "Bearer abc" }) as any)).toBe("abc");
    expect(extractBearer(fakeCtx({ "x-api-key": "xyz" }) as any)).toBe("xyz");
    expect(extractBearer(fakeCtx({}, { token: "secret" }) as any)).toBe("");
  });

  it("/v1/models rejects a token passed as ?token=", async () => {
    const { env } = createMockEnv();
    const res = await app.request("/v1/models?token=master-secret-1234", {}, env);
    expect(res.status).toBe(401);
  });
});

describe("admin CORS", () => {
  it("only echoes the dashboard origin, never *", () => {
    const same = adminCorsHeaders("https://gw.example.com", "gw.example.com");
    expect(same["Access-Control-Allow-Origin"]).toBe("https://gw.example.com");
    const foreign = adminCorsHeaders("https://evil.example.com", "gw.example.com");
    expect(foreign["Access-Control-Allow-Origin"]).toBeUndefined();
    // A look-alike host is not the dashboard either.
    const lookalike = adminCorsHeaders("https://gw.example.com.evil.com", "gw.example.com");
    expect(lookalike["Access-Control-Allow-Origin"]).toBeUndefined();
    expect(adminCorsHeaders(undefined, "gw.example.com")).toEqual({});
  });

  it("the admin router never answers a foreign origin with ACAO (incl. preflight)", async () => {
    // The admin 401/200 carry the restricted header; `src/index.ts` must skip
    // `/api/admin/*` in its global `cors({origin:"*"})` (off-limits patch, see
    // the report) — this asserts the admin router's own guarantee directly.
    const env = createMockEnv().env;
    const listed = await adminRouter.request(
      "http://gw.example.com/virtual-keys",
      // no Origin: the plain API client (curl / CLI) keeps working
      { headers: { Authorization: "Bearer master-secret-1234" } },
      env,
    );
    expect(listed.status).toBe(200);
    expect(listed.headers.get("Access-Control-Allow-Origin")).toBeNull();
    const foreign = await adminRouter.request(
      "http://gw.example.com/virtual-keys",
      { headers: { Authorization: "Bearer master-secret-1234", Origin: "https://evil.example.com" } },
      env,
    );
    expect(foreign.status).toBe(200);
    expect(foreign.headers.get("Access-Control-Allow-Origin")).toBeNull();
    const preflight = await adminRouter.request(
      "http://gw.example.com/virtual-keys",
      { method: "OPTIONS", headers: { Origin: "https://evil.example.com" } },
      env,
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("a same-origin dashboard gets its origin echoed", async () => {
    const { env } = createMockEnv();
    const res = await app.request(
      "/api/admin/config",
      { headers: { ...auth, Origin: "https://gw.example.com", Host: "gw.example.com" } },
      env,
    );
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://gw.example.com");
  });
});

describe("per-key request counters", () => {
  it("recordUsage moves requestsCount / lastUsedAt and lands one batched write", async () => {
    const { env, cache } = createMockEnv();
    const vk = { kind: "virtual", id: "sk-abc", allowedModels: [] } as any;
    await recordUsage(env, vk, "deepseek", 1, 1);
    await recordUsage(env, vk, "deepseek", 1, 1);
    // The batched write lands with the usage flush (1 per window).
    await flushPendingUsage(env);
    expect(cache.has("vkcounters:v1")).toBe(true);
    let counters = await loadVirtualKeyCounters(env);
    expect(counters["sk-abc"].requestsCount).toBe(2);
    expect(counters["sk-abc"].lastUsedAt).toBeTruthy();
    const stored = JSON.parse(cache.get("vkcounters:v1")!);
    expect(stored.keys["sk-abc"].total).toBe(2);

    const read = await loadVirtualKeyCounters(env);
    expect(read["sk-abc"].requestsCount).toBe(2); // every read sees the same total
  });

  it("GET /virtual-keys reports the counters of a key", async () => {
    const { env } = createMockEnv();
    await mutateAdminConfig(env, (cfg) => {
      cfg.virtualKeys["sk-counter"] = {
        id: "sk-counter",
        name: "Counter",
        allowedModels: ["*"],
        totalRequests: 0,
        enabled: true,
        createdAt: new Date().toISOString(),
      };
    });
    await recordUsage(env, { kind: "virtual", id: "sk-counter", allowedModels: ["*"] } as any, "deepseek", 5, 5);
    await flushPendingUsage(env);
    const res = await app.request("/api/admin/virtual-keys", { headers: auth }, env);
    const body = (await res.json()) as { keys: Array<{ id: string; requestsCount: number; lastUsedAt?: string }> };
    const key = body.keys.find((entry) => entry.id === "sk-counter")!;
    expect(key.requestsCount).toBe(1);
    expect(typeof key.lastUsedAt).toBe("string");
    expect((await getUsageSummary(env, "sk-counter")).daily!.requestCount).toBe(1);
  });
});

describe("budget 0 is rejected by the admin API", () => {
  it("rejects a $0 daily/monthly budget and accepts null as unset", async () => {
    const { env } = createMockEnv();
    for (const field of ["dailyBudgetUsd", "monthlyBudgetUsd"]) {
      const zero = await app.request(
        "/api/admin/virtual-keys",
        { method: "POST", headers: auth, body: JSON.stringify({ name: "k", [field]: 0 }) },
        env,
      );
      expect(zero.status).toBe(400);
      const negative = await app.request(
        "/api/admin/virtual-keys",
        { method: "POST", headers: auth, body: JSON.stringify({ name: "k", [field]: -1 }) },
        env,
      );
      expect(negative.status).toBe(400);
    }
    const ok = await app.request(
      "/api/admin/virtual-keys",
      { method: "POST", headers: auth, body: JSON.stringify({ name: "k", dailyBudgetUsd: null }) },
      env,
    );
    expect(ok.status).toBe(200);
    const created = (await ok.json()) as { key: { id: string; dailyBudgetUsd?: number } };
    expect(created.key.dailyBudgetUsd).toBeUndefined();

    const patched = await app.request(
      `/api/admin/virtual-keys/${created.key.id}`,
      { method: "PATCH", headers: auth, body: JSON.stringify({ dailyBudgetUsd: 0 }) },
      env,
    );
    expect(patched.status).toBe(400);
  });
});

describe("admin route validation", () => {
  it("POST /combos rejects an unknown strategy and malformed targets", async () => {
    const { env } = createMockEnv();
    const badStrategy = await app.request(
      "/api/admin/combos",
      { method: "POST", headers: auth, body: JSON.stringify({ name: "c1", strategy: "banana", targets: [] }) },
      env,
    );
    expect(badStrategy.status).toBe(400);

    const unknownProvider = await app.request(
      "/api/admin/combos",
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ name: "c2", targets: [{ provider: "no-such-provider", model: "m" }] }),
      },
      env,
    );
    expect(unknownProvider.status).toBe(400);

    const badWeight = await app.request(
      "/api/admin/combos",
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ name: "c3", targets: [{ provider: "groq", model: "llama", weight: -1 }] }),
      },
      env,
    );
    expect(badWeight.status).toBe(400);

    const good = await app.request(
      "/api/admin/combos",
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          name: "c4",
          strategy: "round-robin",
          targets: [{ provider: "groq", model: "llama", weight: 2, priority: 1 }],
        }),
      },
      env,
    );
    expect(good.status).toBe(200);
  });

  it("DELETE /providers/:id/keys with an out-of-range index is a 404", async () => {
    const { env } = createMockEnv();
    await setStoredProviderCredentials(env, "groq", [{ apiKey: "gsk_one_123456" }]);
    const res = await app.request(
      "/api/admin/providers/groq/keys",
      { method: "DELETE", headers: auth, body: JSON.stringify({ index: 5 }) },
      env,
    );
    expect(res.status).toBe(404);
    // The existing key is untouched.
    expect(await getStoredProviderCredentials(env, "groq")).toHaveLength(1);
  });

  it("POST /proxy-pools/:id/probe with an unknown entryId is a 404", async () => {
    const { env } = createMockEnv();
    const create = await app.request(
      "/api/admin/proxy-pools",
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ name: "pool", entries: [{ id: "e1", url: "socks5://127.0.0.1:1080" }] }),
      },
      env,
    );
    expect(create.status).toBe(200);
    const pool = (await create.json()) as { pool: { id: string } };
    const res = await app.request(
      `/api/admin/proxy-pools/${pool.pool.id}/probe`,
      { method: "POST", headers: auth, body: JSON.stringify({ entryId: "nope" }) },
      env,
    );
    expect(res.status).toBe(404);
  });
});

describe("Antigravity quota buckets", () => {
  it("labels the daily bucket as Daily (not 5h) and hides disabled buckets", async () => {
    const { parseAntigravityWeeklySummary } = await import("@/admin/quotaTracker");
    const rows = parseAntigravityWeeklySummary({
      groups: [
        {
          displayName: "Gemini",
          buckets: [
            { bucketId: "gemini-daily", window: "daily", remainingFraction: 0.25 },
            { bucketId: "gemini-5h", window: "5h", remainingFraction: 0.5 },
            { bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0.9 },
            { bucketId: "gemini-5h-off", window: "5h", disabled: true, remainingFraction: 0 },
          ],
        },
      ],
    });
    expect(rows.gemini_daily?.name).toBe("Gemini (Daily)");
    expect(rows.gemini_daily?.remainingPercentage).toBe(25);
    expect(rows.gemini_session?.name).toBe("Gemini (5h)");
    expect(rows.gemini_session?.remainingPercentage).toBe(50);
    expect(rows.gemini_weekly?.remainingPercentage).toBe(90);
    // Disabled buckets are not rendered as 0%.
    expect(Object.values(rows).every((row) => row.remainingPercentage !== 0)).toBe(true);
  });
});

describe("quota list N+1", () => {
  it("reads the admin config once per list request, not once per probe", async () => {
    const { env } = createMockEnv();
    await setStoredProviderCredentials(env, "deepseek", [{ apiKey: "ds_a" }, { apiKey: "ds_b" }]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ is_available: true, balance_infos: [{ currency: "USD", total_balance: "1.00" }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );
    const store = await import("@/admin/store");
    const spy = vi.spyOn(store, "getAdminConfig");
    const quotas = await import("@/admin/quotaTracker");
    quotas.resetQuotaCache();
    await quotas.listAndProbeQuotas(env, { deadlineMs: 5_000 });
    // Listing + two probes used to read the config three times (+N).
    expect(spy.mock.calls.length).toBeLessThanOrEqual(1);
    spy.mockRestore();
    vi.unstubAllGlobals();
  });
});
