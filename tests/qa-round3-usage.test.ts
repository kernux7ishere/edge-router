import { describe, expect, it, vi } from "vitest";
import type { AuthPrincipal } from "@/admin/auth";
import type { EnvBindings } from "@/types/provider";
import {
  checkBudget,
  flushPendingUsage,
  getUsageSummary,
  recordUsage,
  recordStreamUsage,
  resetUsageThrottle,
} from "@/routing/costTracker";

/**
 * QA-ROUND3 item 1 — live regression: after QA-ALL, neither a streamed nor a
 * non-streamed chat recorded usage. `addUsage` was fire-and-forget
 * (`void Promise.all(...)`), so `ctx.waitUntil(recordUsage(...))` resolved
 * before the KV write and an isolate freeze lost it.
 *
 * These tests assert the write has LANDED as soon as the promise resolves —
 * exactly what `waitUntil` relies on.
 */

const master = { kind: "master", id: "master" } as AuthPrincipal;
const virtual = { kind: "virtual", id: "sk-dur", rpmLimit: 1000 } as AuthPrincipal;

function cacheKv() {
  const store = new Map<string, string>();
  const kv = {
    get: async (key: string | string[]) =>
      Array.isArray(key)
        ? new Map(key.map((name) => [name, store.get(name) ?? null]))
        : (store.get(key) ?? null),
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
    delete: async (key: string) => {
      store.delete(key);
    },
    list: async ({ prefix }: { prefix: string }) => ({
      keys: [...store.keys()].filter((name) => name.startsWith(prefix)).map((name) => ({ name })),
      list_complete: true,
      cursor: undefined,
    }),
  } as unknown as KVNamespace;
  return { store, kv };
}

const env = (kv: KVNamespace) => ({ AUTH_TOKEN: "x", OMNI_CACHE: kv }) as unknown as EnvBindings;

/**
 * KV whose `put` only completes on a later macrotask: a fire-and-forget write
 * (`void Promise.all(...)`) has NOT landed when the caller's promise resolves,
 * which is exactly the isolate freeze the live test hit.
 */
function slowKv(delayMs = 25) {
  const inner = cacheKv();
  const kv = {
    ...(inner.kv as unknown as Record<string, unknown>),
    get: (inner.kv as any).get,
    list: (inner.kv as any).list,
    delete: (inner.kv as any).delete,
    put: async (key: string, value: string) => {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      inner.store.set(key, value);
    },
  } as unknown as KVNamespace;
  return { store: inner.store, kv };
}

describe("usage durability (failure = the isolate freezes right after the promise resolves)", () => {
  it("non-stream: the KV write has landed when recordUsage resolves", async () => {
    resetUsageThrottle();
    const slow = slowKv();
    const e = slow.kv ? env(slow.kv) : env(slow.kv);
    await recordUsage(e, virtual, "deepseek", 10, 5);
    // Frozen isolate right now: nothing else may run, the write must be there.
    expect([...slow.store.keys()].some((k) => k.startsWith(`usage:${virtual.id}:day:`))).toBe(true);
    resetUsageThrottle();
  });

  it("stream: recordStreamUsage resolves only after the write lands", async () => {
    resetUsageThrottle();
    const slow = slowKv();
    await recordStreamUsage(env(slow.kv), master, "groq", { observed: true, promptTokens: 7, completionTokens: 2 });
    expect([...slow.store.keys()].some((k) => k.startsWith("usage:master:day:"))).toBe(true);
    resetUsageThrottle();
  });
});

describe("usage accounting basics", () => {
  it("non-stream tokens are visible to the budget check immediately", async () => {
    resetUsageThrottle();
    const { store, kv } = cacheKv();
    const e = env(kv);

    // Simulate waitUntil: await the promise, then pretend the isolate freezes.
    await recordUsage(e, virtual, "deepseek", 10, 5);
    const snapshot = new Map(store);

    // A frozen isolate does nothing more; the write is already visible.
    const { daily } = await getUsageSummary(env(kv), virtual.id);
    expect(daily?.requestCount).toBe(1);
    expect(daily?.promptTokens).toBe(10);
    expect([...snapshot.keys()].some((k) => k.startsWith(`usage:${virtual.id}:day:`))).toBe(true);
    // The budget check sees it too (no flush needed).
    expect(await checkBudget(e, virtual, { dailyLimitUsd: 0.0000001 })).not.toBeNull();
  });

  it("stream: recordStreamUsage resolves only after the write lands", async () => {
    resetUsageThrottle();
    const { store, kv } = cacheKv();
    const e = env(kv);
    await recordStreamUsage(e, master, "groq", { observed: true, promptTokens: 7, completionTokens: 2 });
    expect([...store.keys()].some((k) => k.startsWith("usage:master:day:"))).toBe(true);
    const { daily } = await getUsageSummary(e, "master");
    expect(daily?.requestCount).toBe(1);
    expect(daily?.promptTokens).toBe(7);
    await flushPendingUsage(e);
  });

  it("a second request inside the throttle window still reports its tokens (pending is counted)", async () => {
    resetUsageThrottle();
    const { kv } = cacheKv();
    const e = env(kv);
    await recordUsage(e, master, "deepseek", 1, 0);
    // Same window: no new write, but the summary/budget include the pending delta.
    await recordUsage(e, master, "deepseek", 1, 0);
    const { daily } = await getUsageSummary(e, "master");
    expect(daily?.requestCount).toBe(2);
    await flushPendingUsage(e);
    expect((await getUsageSummary(e, "master")).daily?.requestCount).toBe(2);
  });

  it("concurrent isolates never overwrite each other's delta (P1-C3)", async () => {
    resetUsageThrottle();
    const { kv } = cacheKv();
    const e = env(kv);
    // Each module instance is one isolate; two isolates share the same KV.
    vi.resetModules();
    const a = await import("@/routing/costTracker");
    const b = await import("@/routing/costTracker");
    a.resetUsageThrottle();
    b.resetUsageThrottle();
    await a.recordUsage(e, master, "deepseek", 4, 0);
    await b.recordUsage(e, master, "deepseek", 6, 0);
    const { daily } = await a.getUsageSummary(e, "master");
    expect(daily?.promptTokens).toBe(10);
  });
});
