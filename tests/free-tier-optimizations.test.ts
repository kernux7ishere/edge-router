import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthPrincipal } from "@/admin/auth";
import type { EnvBindings } from "@/types/provider";
import { enforceRateLimit } from "@/routing/rateLimiter";
import {
  isProviderAvailable,
  recordProviderFailure,
  recordProviderSuccess,
  resetSuccessWriteThrottle,
} from "@/routing/circuitBreaker";
import {
  getUsageSummary,
  recordUsage,
  resetUsageThrottle,
} from "@/routing/costTracker";
import { getRoute, resetRouteCaches } from "@/models/routeCache";
import {
  __resetKeyPoolStateForTests,
  markKeyRateLimited,
  selectCredentialForAttempt,
} from "@/routing/keyPool";

function spyKv() {
  const store = new Map<string, string>();
  let gets = 0;
  let puts = 0;
  let lists = 0;
  const kv = {
    get: async (k: string | string[]) => {
      gets += 1;
      return Array.isArray(k) ? new Map(k.map((x) => [x, store.get(x) ?? null])) : (store.get(k) ?? null);
    },
    put: async (k: string, v: string) => {
      puts += 1;
      store.set(k, v);
    },
    delete: async (k: string) => {
      store.delete(k);
    },
    list: async ({ prefix }: { prefix: string }) => {
      lists += 1;
      return {
        keys: [...store.keys()].filter((n) => n.startsWith(prefix)).map((name) => ({ name })),
        list_complete: true,
        cursor: undefined,
      };
    },
  } as unknown as KVNamespace;
  return {
    store,
    kv,
    counts: () => ({ gets, puts, lists }),
    resetCounts: () => {
      gets = 0;
      puts = 0;
      lists = 0;
    },
  };
}

const master: AuthPrincipal = { kind: "master", id: "master" };

beforeEach(async () => {
  resetSuccessWriteThrottle();
  resetUsageThrottle();
  resetRouteCaches();
  await __resetKeyPoolStateForTests();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("rateLimiter bug fix & fast-deny cache", () => {
  it("enforces global quota sharing (awaited checkKey no longer short-circuits checkGlobal)", async () => {
    const { kv, counts, resetCounts } = spyKv();
    const env = {
      OMNI_CACHE: kv,
      ENABLE_QUOTA_SHARING: "true",
      QUOTA_MAX_REQUESTS: "2",
      QUOTA_WINDOW_SECONDS: "60",
    } as unknown as EnvBindings;

    expect(await enforceRateLimit(env, master)).toBeNull();
    expect(await enforceRateLimit(env, master)).toBeNull();

    // 3rd call hits the global limit and returns 429 with 0 KV ops via fast-deny cache.
    resetCounts();
    const blocked = await enforceRateLimit(env, master);
    expect(blocked?.status).toBe(429);
    expect(counts().gets).toBe(0);
    expect(counts().puts).toBe(0);
  });
});

describe("circuitBreaker Free-tier KV savings", () => {
  it("throttles healthy recordProviderSuccess and caches isProviderAvailable reads", async () => {
    const { kv, counts } = spyKv();
    const env = { OMNI_CACHE: kv } as unknown as EnvBindings;

    for (let i = 0; i < 10; i++) {
      expect(await isProviderAvailable(env, "groq")).toBe(true);
      await recordProviderSuccess(env, "groq");
    }
    // 1 initial read for isProviderAvailable + 1 initial check for recordProviderSuccess, 0 writes.
    expect(counts().gets).toBeLessThanOrEqual(2);
    expect(counts().puts).toBe(0);

    // Failure immediately clears the throttle so recovery writes through.
    for (let i = 0; i < 5; i++) await recordProviderFailure(env, "groq");
    expect(await isProviderAvailable(env, "groq")).toBe(false);
    await recordProviderSuccess(env, "groq");
    expect(await isProviderAvailable(env, "groq")).toBe(true);
  });
});

describe("costTracker Free-tier KV write/read/list savings", () => {
  it("eliminates repeat shard/pointer reads and batches KV writes inside 60s while keeping totals exact", async () => {
    const { kv, counts, resetCounts } = spyKv();
    const env = { OMNI_CACHE: kv } as unknown as EnvBindings;

    for (let i = 0; i < 5; i++) {
      await recordUsage(env, master, "deepseek", 10, 5);
    }
    const writeCounts = counts();
    // 1 initial daily write + 1 initial monthly write + 2 one-time pointer writes = 4 puts (not 12+).
    expect(writeCounts.puts).toBeLessThanOrEqual(4);
    // Only 1 initial shard read + 1 pointer read per period = 4 gets total (not 20).
    expect(writeCounts.gets).toBeLessThanOrEqual(4);

    // Summary includes the batched daily + monthly deltas immediately.
    resetCounts();
    const summary = await getUsageSummary(env, "master");
    expect(summary.daily?.requestCount).toBe(5);
    expect(summary.monthly?.requestCount).toBe(5);
    // 2 lists per period (canonical + 1 deduplicated legacy) × 2 periods = 4 (was 6).
    expect(counts().lists).toBe(4);
  });

  it("does not double-write without TTL when KV rejects with a daily write quota error", async () => {
    let putCalls = 0;
    const kv = {
      get: async () => null,
      put: async () => {
        putCalls += 1;
        throw new Error("KV PUT failed: 429 free tier daily write limit exceeded");
      },
      delete: async () => {},
      list: async () => ({ keys: [], list_complete: true }),
    } as unknown as KVNamespace;

    const env = { OMNI_CACHE: kv } as unknown as EnvBindings;
    await recordUsage(env, master, "groq", 5, 2);
    // 1 attempt for day + 1 attempt for month = 2 puts max (not 4 from blind no-TTL retries).
    expect(putCalls).toBe(2);
  });
});

describe("routeCache negative cache bug fix", () => {
  it("caches missing routes for 15s instead of hitting KV on every request", async () => {
    const { kv, counts } = spyKv();
    expect(await getRoute(kv as never, "missing-model")).toBeNull();
    expect(await getRoute(kv as never, "missing-model")).toBeNull();
    expect(await getRoute(kv as never, "missing-model")).toBeNull();
    expect(counts().gets).toBe(1);
  });
});

describe("keyPool healthy negative cache", () => {
  it("avoids repeated cooldown KV reads on healthy keys and invalidates on markKeyRateLimited", async () => {
    const { kv, counts, resetCounts } = spyKv();
    const env = { OMNI_CACHE: kv, GROQ_API_KEY: "gsk-healthy-1" } as unknown as EnvBindings;

    for (let i = 0; i < 5; i++) {
      const cred = await selectCredentialForAttempt(env, "groq", "llama-3.3-70b-versatile", new Set());
      expect(cred?.apiKey).toBe("gsk-healthy-1");
    }
    // Only 2 KV reads total (cooldown + model block on the 1st call), not 10.
    expect(counts().gets).toBe(2);

    // Marking the key rate-limited invalidates the healthy cache immediately.
    await markKeyRateLimited(env, "gsk-healthy-1", 60, "groq");
    resetCounts();
    const blocked = await selectCredentialForAttempt(env, "groq", "llama-3.3-70b-versatile", new Set());
    expect(blocked).toBeNull();
  });
});
