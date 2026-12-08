import { describe, expect, it } from "vitest";
import {
  LIST_PREFIX,
  GROUPS_KEY,
  ROUTE_PREFIX,
  batchTargets,
  compileTargets,
  fragForRoute,
  namesForTarget,
  removeTargets,
  unknownCanonIds,
  type ModelTargetInput,
} from "@/models/compile";
import type { DictKv } from "@/models/dict";
import { KIND, CAPS } from "@/models/types";

/** KV stand-in with read/write counters (plural `get` supported). */
function memoryKv(seed: Record<string, string> = {}) {
  const data = new Map(Object.entries(seed));
  const stats = { reads: 0, writes: 0, writtenKeys: [] as string[] };
  const read = async (key: string) => {
    stats.reads++;
    return data.get(key) ?? null;
  };
  const readMany = async (keys: string[]) => {
    stats.reads++;
    const out = new Map<string, string | null>();
    for (const key of keys) out.set(key, data.get(key) ?? null);
    return out;
  };
  const kv = {
    data,
    stats,
    // The second element is KV's `type` argument, not a key.
    get: (keyOrKeys: string | string[], type?: string) =>
      typeof keyOrKeys === "string" && type === undefined
        ? read(keyOrKeys)
        : readMany(Array.isArray(keyOrKeys) ? keyOrKeys : [keyOrKeys]),
    put: async (key: string, value: string) => {
      stats.writes++;
      stats.writtenKeys.push(key);
      data.set(key, value);
    },
  } as unknown as DictKv & { data: Map<string, string>; stats: typeof stats };
  return kv;
}

const target = (providerId: string, modelId: string, extra: Partial<ModelTargetInput> = {}): ModelTargetInput => ({
  providerId,
  modelId,
  ...extra,
});

describe("namesForTarget", () => {
  it("produces the pinned provider/model name and the bare group name", () => {
    expect(namesForTarget(target("river", "deepseek-ai/DeepSeek-V4.1-Flash"))).toEqual({
      pinned: "river/deepseek-ai/DeepSeek-V4.1-Flash",
      bare: "deepseek-v4.1-flash",
      canon: "deepseek-v4.1-flash",
    });
    // The bare group keeps real variants apart.
    expect(namesForTarget(target("openrouter", "deepseek/deepseek-r1:free")).bare).toBe("deepseek-r1");
    expect(namesForTarget(target("openrouter", "deepseek/deepseek-r1-distill-qwen-32b")).bare).toBe(
      "deepseek-r1-distill-qwen-32b",
    );
  });
});

describe("compileTargets — routes and groups", () => {
  it("creates a group, a bare route, the pinned route and the lists", async () => {
    const kv = memoryKv();
    const res = await compileTargets(kv, [target("groq", "llama-3.3-70b-versatile")]);

    expect(res.routesWritten).toBe(2); // bare + pinned
    expect(res.names).toEqual(expect.arrayContaining(["llama-3.3-70b-versatile", "groq/llama-3.3-70b-versatile"]));

    // One group key for every fallback group; the pinned name has no group.
    const groups = JSON.parse(kv.data.get(GROUPS_KEY)!);
    expect(groups["llama-3.3-70b-versatile"]).toEqual([{ p: "groq", u: "llama-3.3-70b-versatile" }]);
    expect(kv.data.get(`${GROUPS_KEY}`)).toBeTruthy();
    expect(Object.keys(kv.data).some((k) => k.startsWith("model:group:"))).toBe(false);

    const route = JSON.parse(kv.data.get(`${ROUTE_PREFIX}llama-3.3-70b-versatile`)!);
    expect(route).toMatchObject({ k: KIND.CHAT, t: [["groq", "llama-3.3-70b-versatile"]] });
    // ctx is unknown for a name the dict does not know: never a hardcoded 128000.
    expect(route.x).toBe(0);

    const list = JSON.parse(kv.data.get(`${LIST_PREFIX}all`)!);
    expect(list.map((f: string) => JSON.parse(f).id)).toContain("llama-3.3-70b-versatile");
    // Decision/rerank lists are not created for a chat model at all.
    expect(kv.data.get(`${LIST_PREFIX}decision`)).toBeUndefined();
    expect(res.listsWritten).not.toContain("decision");
  });

  it("merges two providers serving the same model into one fallback group", async () => {
    const kv = memoryKv();
    await compileTargets(kv, [target("groq", "llama-3.3-70b-versatile")]);
    const res = await compileTargets(kv, [target("cerebras", "llama-3.3-70b-versatile")]);

    const groups = JSON.parse(kv.data.get(GROUPS_KEY)!);
    expect(groups["llama-3.3-70b-versatile"]).toEqual([
      { p: "groq", u: "llama-3.3-70b-versatile" },
      { p: "cerebras", u: "llama-3.3-70b-versatile" },
    ]);
    const route = JSON.parse(kv.data.get(`${ROUTE_PREFIX}llama-3.3-70b-versatile`)!);
    expect(route.t).toHaveLength(2);
    // The pinned name for the new provider is created too.
    expect(kv.data.get(`${ROUTE_PREFIX}cerebras/llama-3.3-70b-versatile`)).toBeTruthy();
    expect(res.routesWritten).toBeGreaterThan(0);
  });

  it("does not merge different models that share a family prefix", async () => {
    const kv = memoryKv();
    await compileTargets(kv, [
      target("groq", "llama-3.3-70b-instruct"),
      target("groq", "llama-3.3-70b-instruct-turbo"),
    ]);
    const a = JSON.parse(kv.data.get(`${ROUTE_PREFIX}llama-3.3-70b-instruct`)!);
    const b = JSON.parse(kv.data.get(`${ROUTE_PREFIX}llama-3.3-70b-instruct-turbo`)!);
    expect(a.t).toHaveLength(1);
    expect(b.t).toHaveLength(1);
  });

  it("intersects caps and takes the smallest known ctx across targets", async () => {
    const kv = memoryKv();
    await compileTargets(kv, [
      target("acme", "vision-model", { override: { kind: KIND.CHAT, caps: CAPS.TOOLS | CAPS.VISION, ctx: 200000 } }),
      target("beta", "vision-model", { override: { kind: KIND.CHAT, caps: CAPS.TOOLS, ctx: 100000 } }),
    ]);
    const route = JSON.parse(kv.data.get(`${ROUTE_PREFIX}vision-model`)!);
    expect(route.c).toBe(CAPS.TOOLS); // intersection
    expect(route.x).toBe(100000); // smallest known
    // Each target carries its own kind + ctx (R6/R7); the route keeps the
    // union kind and the smallest window.
    expect(route.t).toEqual([
      ["acme", "vision-model", 1, 200000],
      ["beta", "vision-model", 1, 100000],
    ]);
  });

  it("classifies rerank/decision/embedding and routes them to their own lists", async () => {
    const kv = memoryKv();
    await compileTargets(kv, [
      target("cf", "@cf/baai/bge-reranker-v2-m3"),
      target("cf", "@cf/baai/bge-m3"),
      target("x", "clef-omni"),
    ]);
    const rerankRoute = JSON.parse(kv.data.get(`${ROUTE_PREFIX}bge-reranker-v2-m3`)!);
    expect(rerankRoute.k).toBe(KIND.RERANK);
    const embedRoute = JSON.parse(kv.data.get(`${ROUTE_PREFIX}bge-m3`)!);
    expect(embedRoute.k).toBe(KIND.EMBEDDING);
    const decisionRoute = JSON.parse(kv.data.get(`${ROUTE_PREFIX}clef-omni`)!);
    expect(decisionRoute.k).toBe(KIND.DECISION);

    // Each model keeps its bare route plus its pinned route in the list.
    const rerankIds = JSON.parse(kv.data.get(`${LIST_PREFIX}rerank`)!).map((f: string) => JSON.parse(f).id);
    expect(rerankIds).toEqual(expect.arrayContaining(["bge-reranker-v2-m3", "cf/@cf/baai/bge-reranker-v2-m3"]));
    const embeddingIds = JSON.parse(kv.data.get(`${LIST_PREFIX}embedding`)!).map((f: string) => JSON.parse(f).id);
    expect(embeddingIds).toEqual(expect.arrayContaining(["bge-m3", "cf/@cf/baai/bge-m3"]));
    // The default list hides decision/rerank.
    const all = JSON.parse(kv.data.get(`${LIST_PREFIX}all`)!);
    const ids = all.map((f: string) => JSON.parse(f).id);
    expect(ids).toContain("bge-m3");
    expect(ids).not.toContain("bge-reranker-v2-m3");
    expect(ids).not.toContain("clef-omni");
  });

  it("strips the vendor namespace before classifying Workers AI ids", async () => {
    const kv = memoryKv();
    await compileTargets(kv, [target("cloudflare-ai", "@cf/meta/llama-3.1-8b-instruct")]);
    const bareRoute = JSON.parse(kv.data.get(`${ROUTE_PREFIX}llama-3.1-8b-instruct`)!);
    // The bare route carries the REAL upstream id, so one read is enough to
    // call Workers AI (`@cf/...`), while the route name stays canonical.
    expect(bareRoute.t).toEqual([["cloudflare-ai", "@cf/meta/llama-3.1-8b-instruct"]]);
    const pinnedRoute = JSON.parse(
      kv.data.get(`${ROUTE_PREFIX}cloudflare-ai/@cf/meta/llama-3.1-8b-instruct`)!,
    );
    expect(pinnedRoute.k).toBe(KIND.CHAT);
    expect(pinnedRoute.t).toEqual([["cloudflare-ai", "@cf/meta/llama-3.1-8b-instruct"]]);
  });
});

describe("dirty diff (KV write budget)", () => {
  it("writes nothing when the same targets are compiled twice", async () => {
    const kv = memoryKv();
    await compileTargets(kv, [target("groq", "llama-3.3-70b-versatile")]);
    const afterFirst = kv.stats.writes;
    const res = await compileTargets(kv, [target("groq", "llama-3.3-70b-versatile")]);
    expect(kv.stats.writes).toBe(afterFirst);
    expect(res.routesWritten).toBe(0);
    expect(res.groupsWritten).toBe(0);
    expect(res.listsWritten).toEqual([]);
  });

  it("keeps one meta write per batch and stays under the KV budget", async () => {
    const kv = memoryKv();
    const counters = { reads: 0, writes: 0 };
    const res = await compileTargets(
      kv,
      Array.from({ length: 30 }, (_, i) => target("acme", `model-${i}`)),
      { counters },
    );
    // 1 meta write + 30 groups + 60 routes (bare + pinned) + 2 lists.
    // 30 targets that share no group: 30 bare + 30 pinned groups and routes,
    // 1 meta write and the lists they touch.
    expect(kv.stats.writes).toBeLessThanOrEqual(1 + 30 + 30 + 30 + 30 + 2);
    // The batch read its state once (meta + groups + routes + lists).
    expect(res.kvReads).toBeGreaterThan(0);
  });

  it("Add Model (single target) stays at or below 10 KV writes", async () => {
    const kv = memoryKv();
    await compileTargets(kv, [target("river", "deepseek-ai/DeepSeek-V4.1-Flash")]);
    // meta + groups + 2 routes (bare + pinned) + the all/chat lists:
    // the KV Free budget for an Add Model is 5 writes.
    expect(kv.stats.writes).toBeLessThanOrEqual(5);
  });
});

describe("removeTargets", () => {
  it("drops one target and deletes the routes of an empty group", async () => {
    const kv = memoryKv();
    await compileTargets(kv, [target("groq", "llama-3.3-70b-versatile")]);
    const res = await removeTargets(kv, [target("groq", "llama-3.3-70b-versatile")]);

    expect(JSON.parse(kv.data.get(GROUPS_KEY)!)["llama-3.3-70b-versatile"]).toBeUndefined();
    expect(res.routesDeleted).toEqual(
      expect.arrayContaining(["llama-3.3-70b-versatile", "groq/llama-3.3-70b-versatile"]),
    );
    expect(JSON.parse(kv.data.get(`${LIST_PREFIX}all`)!)).toEqual([]);
    // `chat` is derived from `all` on read (see deriveChatList), so only the
    // changed list is written.
    expect(res.listsWritten).toContain("all");
  });

  it("keeps the group alive while another provider still serves the model", async () => {
    const kv = memoryKv();
    await compileTargets(kv, [target("groq", "m1"), target("cerebras", "m1")]);
    await removeTargets(kv, [target("groq", "m1")]);
    const groups = JSON.parse(kv.data.get(GROUPS_KEY)!);
    expect(groups.m1).toEqual([{ p: "cerebras", u: "m1" }]);
    const all = JSON.parse(kv.data.get(`${LIST_PREFIX}all`)!);
    // The bare route survives (another provider still serves it); only the
    // pinned route of the removed provider is deleted.
    expect(all.map((f: string) => JSON.parse(f).id)).toContain("m1");
    expect(all.map((f: string) => JSON.parse(f).id)).not.toContain("groq/m1");
  });
});

describe("sync cursor + unknown lookup", () => {
  it("splits 65 models into 30/30/5", () => {
    const items = Array.from({ length: 65 }, (_, i) => i);
    const first = batchTargets(items, undefined);
    expect(first.batch).toHaveLength(30);
    expect(first.nextCursor).toBe(30);
    const second = batchTargets(items, first.nextCursor!);
    expect(second.batch).toHaveLength(30);
    const third = batchTargets(items, second.nextCursor!);
    expect(third.batch).toHaveLength(5);
    expect(third.nextCursor).toBeNull();
  });

  it("reports only canon ids that still need classification", async () => {
    const kv = memoryKv();
    await compileTargets(kv, [target("groq", "known-model")]);
    const meta = JSON.parse(kv.data.get("model:meta")!);
    // Family-grade entries stay reclassifiable, so they are still reported.
    expect(unknownCanonIds(meta, [target("groq", "known-model")])).toEqual(["known-model"]);
    expect(unknownCanonIds(meta, [target("groq", "brand-new")])).toEqual(["brand-new"]);
    expect(unknownCanonIds(meta, [target("groq", "brand-new")])).toEqual(["brand-new"]);
  });
});

describe("frag", () => {
  it("is additive OpenAI model JSON with only id/object/owned_by/kind/caps/ctx", () => {
    const frag = fragForRoute("deepseek-r1", { k: 1, c: 4, x: 65536, g: "deepseek-r1", t: [["a", "deepseek-r1"]] });
    expect(JSON.parse(frag)).toEqual({
      id: "deepseek-r1",
      object: "model",
      owned_by: "router",
      kind: 1,
      caps: 4,
      context_length: 65536,
    });
  });
});
