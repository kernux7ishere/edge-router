import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthPrincipal } from "@/admin/auth";
import type { EnvBindings } from "@/types/provider";
import {
  getUsageSummary,
  recordUsage,
  resetUsageThrottle,
  USAGE_WRITE_WINDOW_MS,
} from "@/routing/costTracker";
import { enforceRateLimit } from "@/routing/rateLimiter";

/**
 * KV write-budget fixes: `recordUsage` is throttled per (scope, period) and the
 * rate limiter only writes when the counter actually moves.
 */

interface CacheKv {
  store: Map<string, string>;
  puts: Array<{ key: string; value: string; ttl?: number }>;
  kv: KVNamespace;
}

function cacheKv(): CacheKv {
  const store = new Map<string, string>();
  const puts: CacheKv["puts"] = [];
  const kv = {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string, opts?: { expirationTtl?: number }) => {
      store.set(key, value);
      puts.push({ key, value, ttl: opts?.expirationTtl });
    },
    delete: async (key: string) => {
      store.delete(key);
    },
  } as unknown as KVNamespace;
  return { store, puts, kv };
}

function makeEnv(OMNI_CACHE: KVNamespace): EnvBindings {
  return { AUTH_TOKEN: "x", OMNI_CACHE } as unknown as EnvBindings;
}

const master = { kind: "master", id: "master" } as AuthPrincipal;
const virtualKey = (id: string, rpmLimit: number) =>
  ({ kind: "virtual", id, rpmLimit }) as AuthPrincipal;

beforeEach(() => {
  resetUsageThrottle();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-08T10:00:00Z"));
});

afterEach(() => {
  resetUsageThrottle();
  vi.useRealTimers();
});

describe("recordUsage write throttle", () => {
  it("50 calls inside the window produce at most 2 puts and the totals accumulate", async () => {
    const { puts, kv } = cacheKv();
    const env = makeEnv(kv);

    for (let i = 0; i < 50; i++) {
      await recordUsage(env, master, "deepseek", 10, 5);
    }

    // One write per period type (day + month) — not 50 × 2.
    expect(puts).toHaveLength(2);
    const keys = puts.map((p) => p.key).sort();
    expect(keys).toEqual(["usage:master:day:2026-12-08", "usage:master:month:2026-12"]);

    const stored = JSON.parse(puts[0].value);
    expect(stored.requestCount).toBe(1);
    const { daily, monthly } = await getUsageSummary(env, "master");
    // The first write flushed only its own delta; the rest is pending.
    expect(daily!.requestCount).toBe(1);
    expect(monthly!.requestCount).toBe(1);

    // Next write (after the window) flushes everything accumulated.
    vi.setSystemTime(Date.now() + USAGE_WRITE_WINDOW_MS + 1);
    await recordUsage(env, master, "deepseek", 0, 0);

    const after = await getUsageSummary(env, "master");
    expect(after.daily!.requestCount).toBe(51);
    expect(after.daily!.promptTokens).toBe(500);
    expect(after.daily!.completionTokens).toBe(250);
    expect(after.daily!.totalTokens).toBe(750);
    expect(after.monthly!.requestCount).toBe(51);
    expect(puts).toHaveLength(4);
  });

  it("throttles per scope: a different virtual key writes on its own schedule", async () => {
    const { puts, kv } = cacheKv();
    const env = makeEnv(kv);
    await recordUsage(env, master, "deepseek", 1, 1);
    await recordUsage(env, { kind: "virtual", id: "vk_1" } as AuthPrincipal, "deepseek", 1, 1);
    expect(puts).toHaveLength(4);
    await recordUsage(env, master, "deepseek", 1, 1); // within window: pending
    expect(puts).toHaveLength(4);
  });

  it("starts a fresh bucket when the day rolls over", async () => {
    const { puts, kv } = cacheKv();
    const env = makeEnv(kv);
    await recordUsage(env, master, "deepseek", 1, 1);
    vi.setSystemTime(new Date("2026-12-09T00:00:01Z"));
    await recordUsage(env, master, "deepseek", 2, 0);
    expect(puts.map((p) => p.key)).toContain("usage:master:day:2026-12-09");
    const today = JSON.parse(puts.find((p) => p.key === "usage:master:day:2026-12-09")!.value);
    expect(today.promptTokens).toBe(2);
  });
});

describe("rate limiter KV writes", () => {
  it("writes once per allowed request and none for a rejected one", async () => {
    const { puts, kv } = cacheKv();
    const env = makeEnv(kv);
    const principal = virtualKey("vk_rl", 2);

    expect(await enforceRateLimit(env, principal, undefined, false)).toBeNull();
    expect(await enforceRateLimit(env, principal, undefined, false)).toBeNull();
    expect(puts).toHaveLength(2);

    const blocked = await enforceRateLimit(env, principal, undefined, false);
    expect(blocked).not.toBeNull();
    expect(blocked!.status).toBe(429);
    // The rejected request did not write the counter.
    expect(puts).toHaveLength(2);
  });

  it("returns a clear 429 JSON with Retry-After", async () => {
    const { kv } = cacheKv();
    const env = makeEnv(kv);
    const principal = virtualKey("vk_rl2", 1);
    await enforceRateLimit(env, principal, undefined, false);
    const blocked = await enforceRateLimit(env, principal, undefined, false);
    expect(blocked).not.toBeNull();
    const retryAfter = Number(blocked!.headers.get("Retry-After"));
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);
    const body = (await blocked!.json()) as any;
    expect(body.error.type).toBe("rate_limit");
    expect(body.error.code).toBe("rate_limit_exceeded");
    expect(body.error.retry_after).toBe(retryAfter);
    expect(body.error.message).toMatch(/retry in \d+s/);
  });
});
