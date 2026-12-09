import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthPrincipal } from "@/admin/auth";
import type { EnvBindings } from "@/types/provider";
import {
  checkBudget,
  flushPendingUsage,
  getUsageSummary,
  recordStreamUsage,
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
    // Batch reads (`get([...])`) return a Map, like the real binding.
    get: async (key: string | string[]) =>
      Array.isArray(key)
        ? new Map(key.map((name) => [name, store.get(name) ?? null]))
        : (store.get(key) ?? null),
    put: async (key: string, value: string, opts?: { expirationTtl?: number }) => {
      store.set(key, value);
      puts.push({ key, value, ttl: opts?.expirationTtl });
    },
    delete: async (key: string) => {
      store.delete(key);
    },
    // The usage reader discovers per-isolate shards through `list`.
    list: async ({ prefix }: { prefix: string }) => ({
      keys: [...store.keys()].filter((name) => name.startsWith(prefix)).map((name) => ({ name })),
      list_complete: true,
      cursor: undefined,
    }),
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
  it("50 calls inside the window stay throttled and no usage is lost", async () => {
    const { kv, puts } = cacheKv();
    const env = makeEnv(kv);

    for (let i = 0; i < 50; i++) {
      await recordUsage(env, master, "deepseek", 10, 5);
    }
    // A 50-request burst costs a handful of KV read-modify-write passes (each
    // = one row put + one keys put), not one per request.
    expect(puts.length).toBeGreaterThan(0);
    expect(puts.length).toBeLessThanOrEqual(24);

    // P1-C2: a pending delta is never dropped — waiting out the window (or an
    // explicit flush) folds every call into the row, nothing is skipped.
    vi.setSystemTime(Date.now() + USAGE_WRITE_WINDOW_MS + 1);
    await recordUsage(env, master, "deepseek", 0, 0);
    // Backfill: a pass still in flight when the post-window write ran left its
    // delta queued; an explicit flush (storage path / janitor) lands it.
    await flushPendingUsage(env);
    await flushPendingUsage(env);

    const { daily, monthly } = await getUsageSummary(env, "master");
    expect(daily!.requestCount).toBe(51);
    expect(daily!.promptTokens).toBe(500);
    expect(daily!.completionTokens).toBe(250);
    expect(daily!.totalTokens).toBe(750);
    expect(monthly!.requestCount).toBe(51);
    expect(monthly!.promptTokens).toBe(500);
  });

  it("throttles per scope: a different virtual key writes on its own schedule", async () => {
    const { puts, kv } = cacheKv();
    const env = makeEnv(kv);
    await recordUsage(env, master, "deepseek", 1, 1);
    await recordUsage(env, { kind: "virtual", id: "vk_1" } as AuthPrincipal, "deepseek", 1, 1);
    await flushPendingUsage(env);
    // 2 usage rows per scope (4) + ONE shared per-key counter write for the
    // virtual key (`vkcounters:v1`, P2 requestsCount/lastUsedAt).
    const usagePuts = puts.filter(
      (entry) => !entry.key.startsWith("vkcounters:") && !entry.key.startsWith("usageptr:"),
    );
    const counterPuts = puts.filter((entry) => entry.key === "vkcounters:v1");
    expect(usagePuts).toHaveLength(4);
    expect(counterPuts).toHaveLength(1);
    expect(JSON.parse(counterPuts[0].value).keys.vk_1.total).toBe(1);
    const total = puts.length;
    await recordUsage(env, master, "deepseek", 1, 1); // within window: pending
    expect(puts).toHaveLength(total);
  });

  it("starts a fresh bucket when the day rolls over", async () => {
    const { puts, kv } = cacheKv();
    const env = makeEnv(kv);
    await recordUsage(env, master, "deepseek", 1, 1);
    vi.setSystemTime(new Date("2026-12-09T00:00:01Z"));
    await recordUsage(env, master, "deepseek", 2, 0);
    // Writes land on the isolate's shard of the day's record (P1-C3).
    const todayPut = puts.find((p) => p.key.startsWith("usage:master:day:2026-12-09"));
    expect(todayPut).toBeTruthy();
    expect(JSON.parse(todayPut!.value).promptTokens).toBe(2);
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
