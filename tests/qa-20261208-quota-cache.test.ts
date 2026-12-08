import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EnvBindings } from "@/types/provider";
import { setStoredProviderCredentials } from "@/admin/store";
import * as quotaModule from "@/admin/quotaTracker";
import {
  fetchConnectionQuotaCached,
  listQuotaConnections,
  probeQuotaConnections,
  QUOTA_TIMEOUT,
  quotaDeadlineResult,
  resetQuotaCache,
  type QuotaConnectionSummary,
} from "@/admin/quotaTracker";

/**
 * QA-ALL 2026-12-08 — P1-C6: `GET /api/admin/quotas` must not probe every
 * connection on every call: short cache, in-flight dedup, bounded concurrency
 * and a total deadline.
 */

function createMockEnv() {
  const keys = new Map<string, string>();
  const cache = new Map<string, string>();
  const kv = (store: Map<string, string>): KVNamespace =>
    ({
      get: async (key: string) => store.get(key) ?? null,
      put: async (key: string, value: string) => {
        store.set(key, value);
      },
      delete: async (key: string) => {
        store.delete(key);
      },
    }) as unknown as KVNamespace;
  const env = {
    AUTH_TOKEN: "x",
    OMNI_KEYS: kv(keys),
    OMNI_CACHE: kv(cache),
  } as unknown as EnvBindings;
  return { env, keys, cache };
}

function deepseekOk() {
  return new Response(JSON.stringify({ is_available: true, balance_infos: [{ currency: "USD", total_balance: "10.00" }] }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

beforeEach(() => {
  resetQuotaCache();
});

afterEach(() => {
  resetQuotaCache();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("P1-C6 quota probe cache", () => {
  it("serves the second read of one connection from the isolate memo", async () => {
    const { env } = createMockEnv();
    await setStoredProviderCredentials(env, "deepseek", [{ apiKey: "sk-ds" }]);
    const fetchMock = vi.fn(async () => deepseekOk());
    vi.stubGlobal("fetch", fetchMock);

    const first = await fetchConnectionQuotaCached(env, "deepseek", { index: 0 });
    const second = await fetchConnectionQuotaCached(env, "deepseek", { index: 0 });
    expect(first.quotas.length).toBeGreaterThan(0);
    expect(second.quotas).toEqual(first.quotas);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("re-probes once the isolate memo expires", async () => {
    const { env } = createMockEnv();
    await setStoredProviderCredentials(env, "deepseek", [{ apiKey: "sk-ds" }]);
    const fetchMock = vi.fn(async () => deepseekOk());
    vi.stubGlobal("fetch", fetchMock);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await fetchConnectionQuotaCached(env, "deepseek", { index: 0 });
      await fetchConnectionQuotaCached(env, "deepseek", { index: 0 });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      vi.setSystemTime(Date.now() + 91_000);
      await fetchConnectionQuotaCached(env, "deepseek", { index: 0 });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("force bypasses the cache (manual refresh)", async () => {
    const { env } = createMockEnv();
    await setStoredProviderCredentials(env, "deepseek", [{ apiKey: "sk-ds" }]);
    const fetchMock = vi.fn(async () => deepseekOk());
    vi.stubGlobal("fetch", fetchMock);
    await fetchConnectionQuotaCached(env, "deepseek", { index: 0 });
    await fetchConnectionQuotaCached(env, "deepseek", { index: 0 }, { force: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("dedups concurrent reads of the same connection", async () => {
    const { env } = createMockEnv();
    await setStoredProviderCredentials(env, "deepseek", [{ apiKey: "sk-ds" }]);
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchMock = vi.fn(async () => {
      await gate;
      return deepseekOk();
    });
    vi.stubGlobal("fetch", fetchMock);
    const pending = Promise.all(
      Array.from({ length: 5 }, () => fetchConnectionQuotaCached(env, "deepseek", { index: 0 })),
    );
    release?.();
    const results = await pending;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    for (const result of results) expect(result.quotas.length).toBeGreaterThan(0);
  });

  it("shares successful reads across isolates through KV and re-probes after the TTL", async () => {
    const { env, cache } = createMockEnv();
    await setStoredProviderCredentials(env, "deepseek", [{ apiKey: "sk-ds" }]);
    const fetchMock = vi.fn(async () => deepseekOk());
    vi.stubGlobal("fetch", fetchMock);
    await fetchConnectionQuotaCached(env, "deepseek", { index: 0 });
    expect(Array.from(cache.keys()).some((key) => key.startsWith("quota_cache_v1:"))).toBe(true);

    // A fresh isolate: empty memo, no in-flight, but the KV blob is valid.
    resetQuotaCache();
    const fromKv = await fetchConnectionQuotaCached(env, "deepseek", { index: 0 });
    expect(fromKv.quotas.length).toBeGreaterThan(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Expired KV entry: probe again.
    resetQuotaCache();
    for (const key of Array.from(cache.keys())) {
      if (key.startsWith("quota_cache_v1:")) cache.set(key, JSON.stringify({ fetchedAt: Date.now() - 10 * 60_000, connections: {} }));
    }
    await fetchConnectionQuotaCached(env, "deepseek", { index: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("never caches auth failures over a good result", async () => {
    const { env } = createMockEnv();
    await setStoredProviderCredentials(env, "deepseek", [{ apiKey: "sk-ds" }]);
    const fetchMock = vi.fn(async () => new Response("{}", { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);
    const res = await fetchConnectionQuotaCached(env, "deepseek", { index: 0 });
    expect(res.error).toMatch(/401/);
  });
});

describe("P1-C6 bounded probing", () => {
  const connection = (provider: string, index: number): QuotaConnectionSummary => ({
    connectionId: `${provider}:${index}`,
    provider,
    providerName: provider,
    index,
    name: `Key ${index}`,
    maskedKey: "****",
    priority: index + 1,
    enabled: true,
    authType: "bearer",
    quotaSupported: true,
  });

  it("caps the number of concurrent probes", async () => {
    const { env } = createMockEnv();
    const conns = Array.from({ length: 8 }, (_, i) => connection(`p${i}`, 0));
    let inFlight = 0;
    let peak = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
        return new Response(JSON.stringify({ data: {} }), { status: 200 });
      }),
    );
    const probed = await probeQuotaConnections(env, conns, { concurrency: 2, deadlineMs: 5000 });
    expect(probed).not.toBe(QUOTA_TIMEOUT);
    expect(peak).toBeLessThanOrEqual(2);
  });

  it("bounds a hanging probe with the per-connection budget", async () => {
    const { env } = createMockEnv();
    await setStoredProviderCredentials(env, "deepseek", [{ apiKey: "sk-hang" }]);
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          }),
      ),
    );
    const started = Date.now();
    const result = await fetchConnectionQuotaCached(env, "deepseek", { index: 0 }, { timeoutMs: 30 });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(result.timedOut).toBe(true);
    expect(result.error).toMatch(/timed out/i);
  });

  it("bounds the list + probe pass with one deadline", async () => {
    // A hanging probe reports a per-connection error, not a hung request
    // (per-connection budget smaller than the pass deadline).
    const { env } = createMockEnv();
    await setStoredProviderCredentials(env, "deepseek", [{ apiKey: "sk-hang" }]);
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    const started = Date.now();
    const pass = await probeQuotaConnections(env, [connection("deepseek", 0)], {
      concurrency: 1,
      deadlineMs: 5_000,
      probeTimeoutMs: 30,
    });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(Array.isArray(pass)).toBe(true);
    if (Array.isArray(pass)) {
      const row = pass[0] as QuotaConnectionSummary;
      expect(row.error).toMatch(/timed out/i);
      expect(row.quotas).toEqual([]);
    }
  });

  it("listAndProbeQuotas answers the static rows on a pass-level deadline", async () => {
    const { env } = createMockEnv();
    const pass = await quotaModule.listAndProbeQuotas(env, { concurrency: 2, deadlineMs: 3_000 });
    expect(pass.timedOut).toBe(false);
    expect(Array.isArray(pass.connections)).toBe(true);
  });

  it("never fetches connections without a quota API", async () => {
    const { env } = createMockEnv();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const conn = { ...connection("groq", 0), quotaSupported: false };
    const probed = await probeQuotaConnections(env, [conn], { concurrency: 2, deadlineMs: 1000 });
    expect(probed).toEqual([conn]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("listQuotaConnections reports one row per stored credential", async () => {
    const { env } = createMockEnv();
    await setStoredProviderCredentials(env, "deepseek", [{ apiKey: "sk-a" }, { apiKey: "sk-b" }]);
    const all = await listQuotaConnections(env);
    const deepseek = all.filter((conn) => conn.provider === "deepseek");
    expect(deepseek).toHaveLength(2);
  });
});
