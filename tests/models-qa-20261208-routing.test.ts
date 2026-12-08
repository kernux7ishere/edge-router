import { describe, expect, it } from "vitest";
import {
  GROUPS_KEY,
  LIST_PREFIX,
  ROUTE_PREFIX,
  compileTargets,
  pinnedTargetInput,
  removeTargets,
  routeKindFor,
  type CompiledRoute,
  type ModelTargetInput,
} from "@/models/compile";
import { pickTargets, resetRouteCaches } from "@/models/routeCache";
import { KIND } from "@/models/types";
import type { DictKv } from "@/models/dict";

function memoryKv(seed: Record<string, string> = {}) {
  const data = new Map(Object.entries(seed));
  const get = async (keyOrKeys: string | string[]) => {
    if (Array.isArray(keyOrKeys)) {
      const out = new Map<string, string | null>();
      for (const k of keyOrKeys) out.set(k, data.get(k) ?? null);
      return out;
    }
    return data.get(keyOrKeys) ?? null;
  };
  return { data, get, put: async (key: string, value: string) => void data.set(key, value) } as unknown as DictKv & { data: Map<string, string> };
}

const target = (providerId: string, modelId: string, extra: Partial<ModelTargetInput> = {}): ModelTargetInput => ({ providerId, modelId, ...extra });

describe("R4: removeTargets rewrites the bare route of a surviving group", () => {
  it("drops the removed provider from the bare route", async () => {
    const kv = memoryKv();
    await compileTargets(kv, [target("groq", "shared-model"), target("cerebras", "shared-model")]);
    const before = JSON.parse(kv.data.get(`${ROUTE_PREFIX}shared-model`)!);
    expect(before.t.map((t: string[]) => t[0])).toEqual(["groq", "cerebras"]);

    await removeTargets(kv, [target("groq", "shared-model")]);
    const after = JSON.parse(kv.data.get(`${ROUTE_PREFIX}shared-model`)!);
    expect(after.t.map((t: string[]) => t[0])).toEqual(["cerebras"]);
    // The removed provider's pinned route is gone.
    expect(kv.data.get(`${ROUTE_PREFIX}groq/shared-model`)).toBe("");
  });
});

describe("R5: bare group key is the conservative routeGroup", () => {
  it("keeps two dated variants in separate fallback groups", async () => {
    const kv = memoryKv();
    await compileTargets(kv, [target("a", "model-2026-01-01"), target("b", "model-2026-02-01")]);
    const groups = JSON.parse(kv.data.get(GROUPS_KEY)!);
    expect(Object.keys(groups).sort()).toEqual(["model-2026-01-01", "model-2026-02-01"]);
  });
});

describe("R6: route kind is the union, targets keep their own kind", () => {
  it("a chat and an embedding target stay routable on both endpoints", async () => {
    const kv = memoryKv();
    await compileTargets(kv, [
      target("acme", "dual-model", { override: { kind: KIND.CHAT } }),
      target("beta", "dual-model", { override: { kind: KIND.EMBEDDING } }),
    ]);
    const route: CompiledRoute = JSON.parse(kv.data.get(`${ROUTE_PREFIX}dual-model`)!);
    expect(route.k).toBe(KIND.CHAT | KIND.EMBEDDING);
    // Each target keeps its own kind (the optional third element).
    expect(route.t.map((t: Array<string | number>) => [t[0], t[2], t[3]])).toEqual([
      ["acme", KIND.CHAT, 0],
      ["beta", KIND.EMBEDDING, 0],
    ]);
    // Per endpoint, only the target of that kind is eligible.
    const chat = pickTargets(route, { kind: KIND.CHAT });
    expect(chat).toEqual([["acme", "dual-model"]]);
    const embed = pickTargets(route, { kind: KIND.EMBEDDING });
    expect(embed).toEqual([["beta", "dual-model"]]);
    expect(routeKindFor([KIND.CHAT, KIND.EMBEDDING])).toBe(KIND.CHAT | KIND.EMBEDDING);
  });

  it("an override for one provider does not leak into the bare group route", async () => {
    const kv = memoryKv();
    await compileTargets(kv, [
      pinnedTargetInput(target("acme", "pg-model", { override: { kind: KIND.EMBEDDING } })),
      target("beta", "pg-model"),
    ]);
    const bare: CompiledRoute = JSON.parse(kv.data.get(`${ROUTE_PREFIX}pg-model`)!);
    // beta keeps the classified chat kind, acme stays embedding.
    expect(bare.k & KIND.CHAT).toBe(KIND.CHAT);
    expect(bare.k & KIND.EMBEDDING).toBe(KIND.EMBEDDING);
    const chatOnly = pickTargets(bare, { kind: KIND.CHAT }).map(([p]) => p);
    expect(chatOnly).toEqual(["beta"]);
    const embedOnly = pickTargets(bare, { kind: KIND.EMBEDDING }).map(([p]) => p);
    expect(embedOnly).toEqual(["acme"]);
    const pinned: CompiledRoute = JSON.parse(kv.data.get(`${ROUTE_PREFIX}acme/pg-model`)!);
    expect(pinned.k).toBe(KIND.EMBEDDING);
  });
});

describe("R7: ctx filter is per target", () => {
  it("a small member does not drop the large target from the fallback", () => {
    resetRouteCaches();
    const route: CompiledRoute = {
      k: KIND.CHAT,
      c: 0,
      x: 8000,
      g: "m",
      t: [
        ["a", "small", KIND.CHAT, 8000],
        ["b", "large", KIND.CHAT, 128000],
      ],
    };
    // ~200k chars ≈ 57k tokens: only the large target fits, and it stays.
    const picked = pickTargets(route, { contentLength: 200_000, kind: KIND.CHAT });
    expect(picked).toEqual([["b", "large"]]);
    // Nothing fits: the largest ctx target is the last resort.
    const overflow = pickTargets(route, { contentLength: 1_000_000, kind: KIND.CHAT });
    expect(overflow).toEqual([["b", "large"]]);
  });
});
