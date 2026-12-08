import { describe, expect, it, vi } from "vitest";
import { getMany, KV_BULK_GET_LIMIT } from "@/models/kvBatch";
import type { DictKv } from "@/models/dict";

/**
 * Cloudflare KV `GET_BULK` rejects more than 100 keys ("You can request a
 * maximum of 100 keys"). A first compile of a large provider touches > 100
 * route names at once, which made the whole Sync fail (live: a compiled list
 * missing an entire provider). These tests pin the batching.
 */

function memoryKv(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  const calls: string[][] = [];
  const kv = {
    get: async (keys: string[] | string, _type?: "text") => {
      if (typeof keys === "string") return store.get(keys) ?? null;
      calls.push([...keys]);
      if (keys.length > KV_BULK_GET_LIMIT) throw new Error("You can request a maximum of 100 keys");
      return new Map(keys.map((k) => [k, store.get(k) ?? null]));
    },
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
  } as unknown as DictKv;
  return { kv, store, calls };
}

describe("getMany (KV bulk get ≤ 100 keys)", () => {
  it("splits 250 keys into three bulk calls and merges every value", async () => {
    const seed = Object.fromEntries(Array.from({ length: 250 }, (_, i) => [`k${i}`, `v${i}`]));
    const { kv, calls } = memoryKv(seed);
    const keys = Array.from({ length: 250 }, (_, i) => `k${i}`);
    const values = await getMany(kv, keys);
    expect(calls.map((c) => c.length)).toEqual([100, 100, 50]);
    expect(values.size).toBe(250);
    expect(values.get("k0")).toBe("v0");
    expect(values.get("k249")).toBe("v249");
  });

  it("dedupes keys and keeps missing ones as null", async () => {
    const { kv, calls } = memoryKv({ a: "1" });
    const values = await getMany(kv, ["a", "a", "b"]);
    expect(calls[0]).toEqual(["a", "b"]);
    expect(values.get("a")).toBe("1");
    expect(values.get("b")).toBeNull();
  });

  it("an empty list makes no call", async () => {
    const { kv, calls } = memoryKv();
    expect((await getMany(kv, [])).size).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("a provider's first compile no longer fails on the route bulk read", async () => {
    const { compileTargets, ROUTE_PREFIX } = await import("@/models/compile");
    const { kv, store, calls } = memoryKv();
    // 130 distinct models: the route pass reads > 100 route keys at once.
    const targets = Array.from({ length: 130 }, (_, i) => ({ providerId: "big", modelId: `model-${i}` }));
    const result = await compileTargets(kv, targets);
    expect(result.names.length).toBeGreaterThan(100);
    for (const name of result.names) {
      expect(store.has(`${ROUTE_PREFIX}${name}`)).toBe(true);
    }
    // Every bulk read respected the platform cap.
    for (const call of calls) expect(call.length).toBeLessThanOrEqual(KV_BULK_GET_LIMIT);
  });
});
