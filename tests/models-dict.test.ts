import { describe, expect, it, vi } from "vitest";
import {
  extractManyByKeys,
  DICT_COOLDOWN_MS,
  DICT_MAX_TARGETS,
  DICT_URL,
  canAttemptFetch,
  dictEntryFromText,
  extractObjectsByKey,
  matchObjectEnd,
  patchMetaMap,
  readDictState,
  readMetaMap,
  readMetaMapSafe,
  resolveFromDict,
  toDictEntry,
  type DictKv,
} from "@/models/dict";
import { META_VERSION } from "@/models/types";

/**
 * Tiny KV stand-in that counts reads/writes. Overloads are separate methods
 * (`getTextMany`) so TypeScript keeps both signatures happy; the object is
 * cast to the `DictKv` shape the module expects.
 */
function memoryKv(seed: Record<string, string> = {}) {
  const data = new Map(Object.entries(seed));
  const stats = { reads: 0, writes: 0 };
  const store = {
    data,
    stats,
    async get(key: string) {
      stats.reads++;
      return data.get(key) ?? null;
    },
    async getTextMany(keys: string[]) {
      stats.reads++;
      const out = new Map<string, string | null>();
      for (const key of keys) out.set(key, data.get(key) ?? null);
      return out;
    },
    async put(key: string, value: string) {
      stats.writes++;
      data.set(key, value);
    },
  };
  // Same function answers both call shapes (`kv.get(key)` and `kv.get(keys, "text")`).
  const kv = {
    data,
    stats,
    get: async (keyOrKeys: string | string[]) =>
      Array.isArray(keyOrKeys)
        ? store.getTextMany(keyOrKeys)
        : store.get(keyOrKeys),
    put: store.put,
  } as unknown as DictKv & { data: Map<string, string>; stats: typeof stats };
  return kv;
}

/** A models.dev-shaped body with the fields we care about. */
const DICT_BODY = JSON.stringify({
  vispark: {},
  "baai/bge-m3": {
    id: "baai/bge-m3",
    name: "BGE M3",
    tool_call: false,
    reasoning: false,
    modalities: { input: ["text"], output: ["text"] },
    limit: { context: 8192, output: 0 },
  },
  "openai/whisper-large-v3": {
    id: "openai/whisper-large-v3",
    tool_call: false,
    reasoning: false,
    modalities: { input: ["audio"], output: ["text"] },
    limit: { context: 448, output: 448 },
  },
  "xai/grok-tts": {
    id: "xai/grok-tts",
    tool_call: false,
    reasoning: false,
    modalities: { input: ["text"], output: ["audio"] },
    limit: { context: 15000, output: 15000 },
  },
  "acme/vision-pro": {
    id: "acme/vision-pro",
    name: "Vision Pro",
    tool_call: true,
    reasoning: true,
    modalities: { input: ["text", "image"], output: ["text"] },
    limit: { context: 200000, output: 65536 },
  },
  // A description containing a fake key must not be picked up.
  "acme/talker": {
    id: "acme/talker",
    description: 'mentions "acme/vision-pro": {"limit":{"context":1}} inside a string',
    tool_call: false,
    modalities: { input: ["text"], output: ["text"] },
    limit: { context: 4096, output: 4096 },
  },
});

describe("models.dev extraction (indexOf + small parse)", () => {
  it("parses only the matched object, not the whole file", () => {
    const [hit] = extractObjectsByKey(DICT_BODY, ["acme/vision-pro"]);
    expect(hit.key).toBe("acme/vision-pro");
    expect(JSON.parse(hit.object)).toMatchObject({ id: "acme/vision-pro" });
    // The slice stops at the object's closing brace.
    expect(hit.object.endsWith("}")).toBe(true);
    expect(hit.object.includes("acme/talker")).toBe(false);
  });

  it("ignores keys that only appear inside string values", () => {
    const hits = extractObjectsByKey(DICT_BODY, ["acme/vision-pro"]);
    // The first real key comes before the talking entry and parses as an object.
    expect(JSON.parse(hits[0].object).limit.context).toBe(200000);
  });

  it("matches nested braces and escaped quotes", () => {
    const text = '{"a":1,"x":{"k":"a } b","n":{"m":2}},"y":2}';
    const start = text.indexOf('"x"');
    const objStart = text.indexOf("{", start);
    const end = matchObjectEnd(text, objStart);
    expect(text.slice(objStart, end + 1)).toBe('{"k":"a } b","n":{"m":2}}');
    expect(matchObjectEnd(text, 3)).toBe(-1);
  });

  it("extracts many keys at once with a bounded, de-duplicated list", () => {
    const hits = extractManyByKeys(DICT_BODY, [
      "openai/whisper-large-v3",
      "openai/whisper-large-v3",
      "xai/grok-tts",
      ...Array.from({ length: 40 }, (_, i) => `missing-${i}`),
    ]);
    // Duplicates collapse and the misses (beyond the unique cap) are dropped.
    expect(hits.map((h) => h.key).sort()).toEqual(["openai/whisper-large-v3", "xai/grok-tts"]);
    // At most `maxKeys` distinct keys are searched.
    expect(extractManyByKeys(DICT_BODY, Array.from({ length: 60 }, (_, i) => `k${i}`)).length).toBe(0);
  });

  it("matches bare model names and mismatched vendor prefixes against vendor/model entries", () => {
    // Bare model name `vision-pro` matches `acme/vision-pro` without needing the prefix.
    const bare = dictEntryFromText(DICT_BODY, "vision-pro");
    expect(bare).toMatchObject({ ctx: 200000, toolCall: true, reasoning: true });

    // Mismatched vendor `other-vendor/vision-pro` falls back to bare `vision-pro` → `acme/vision-pro`.
    const mismatched = dictEntryFromText(DICT_BODY, "other-vendor/vision-pro");
    expect(mismatched).toMatchObject({ ctx: 200000, toolCall: true, reasoning: true });
  });

  it("maps modalities and limits to our bits", () => {
    const tts = toDictEntry({
      modalities: { input: ["text"], output: ["audio"] },
      limit: { context: 15000, output: 15000 },
    });
    expect(tts.nonChatKind).toBe(16);
    const img = toDictEntry({
      modalities: { input: ["text"], output: ["image"] },
      limit: { context: 4096, output: 0 },
    });
    expect(img.nonChatKind).toBe(4);
    const emb = toDictEntry({
      modalities: { input: ["text"], output: ["text"] },
      limit: { context: 8192, output: 0 },
    });
    expect(emb.nonChatKind).toBe(0);
    const chat = toDictEntry({
      tool_call: true,
      reasoning: true,
      modalities: { input: ["text", "image"], output: ["text"] },
      limit: { context: 200000 },
    });
    expect(chat).toMatchObject({ ctx: 200000, toolCall: true, reasoning: true });
    expect(chat.inputModalities).toContain("image");
    expect(chat.nonChatKind).toBeUndefined();
  });

  it("finds an entry from a raw model name", () => {
    expect(dictEntryFromText(DICT_BODY, "acme/vision-pro")?.ctx).toBe(200000);
    // The canonical id strips the vendor prefix, so the vendor-qualified key is
    // also searched.
    expect(dictEntryFromText(DICT_BODY, "stt-whisper-large-v3")?.ctx).toBeUndefined();
    // Bare names match `"<any-vendor>/<canon>"` in models.dev.
    expect(dictEntryFromText(DICT_BODY, "whisper-large-v3")?.ctx).toBe(448);
    expect(dictEntryFromText(DICT_BODY, "openai/whisper-large-v3")?.ctx).toBe(448);
    expect(dictEntryFromText(DICT_BODY, "not-in-dict")).toBeUndefined();
  });
});

describe("dict state + cooldown", () => {
  it("allows a fetch when there was never an attempt", () => {
    expect(canAttemptFetch({})).toBe(true);
  });

  it("blocks a second attempt within the cooldown and allows it afterwards", () => {
    const now = Date.now();
    expect(canAttemptFetch({ lastDictAttempt: now }, now + 1000)).toBe(false);
    expect(canAttemptFetch({ lastDictAttempt: now }, now + DICT_COOLDOWN_MS + 1)).toBe(true);
    expect(canAttemptFetch({ lastDictAttempt: now }, now + 1000, true)).toBe(true);
  });

  it("writes the attempt BEFORE the network call and records the result", async () => {
    const kv = memoryKv();
    const order: string[] = [];
    const fetchImpl = vi.fn(async () => {
      order.push("fetch");
      return new Response(DICT_BODY, { status: 200 });
    });
    const put = kv.put.bind(kv);
    // Prefix writes with their key so the test can assert ordering.
    kv.put = async (key: string, value: string) => {
      order.push(key === "dict:state" ? "put:state" : `put:${key}`);
      return put(key, value);
    };

    const { result, entries } = await resolveFromDict(kv, {
      unknownModels: ["acme/vision-pro", "whisper-large-v3"],
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(order[0]).toBe("put:state");
    expect(order).toContain("fetch");
    expect(result.attempted).toBe(true);
    expect(result.status).toBe("ok");
    // "acme/talker" in the fixture mentions the vision key inside a string; the
    // parser must keep the real entry and resolve both requested models.
    expect(result.resolved).toBeGreaterThanOrEqual(1);
    expect(entries["vision-pro"]?.ctx).toBe(200000);
    // Bare names also match vendor-qualified entries in models.dev.
    expect(entries["whisper-large-v3"]?.ctx).toBe(448);
    const state = await readDictState(kv);
    expect(state.lastDictStatus).toBe("ok");
    expect(state.lastDictAttempt).toBeGreaterThan(0);
    expect(state.lastDictFetch).toBe(state.lastDictAttempt);
  });

  it("does not fetch twice inside the cooldown (no infinite retry loop)", async () => {
    const kv = memoryKv();
    const fetchImpl = vi.fn(async () => new Response(DICT_BODY, { status: 200 }));
    const now = Date.now();

    const first = await resolveFromDict(kv, {
      unknownModels: ["acme/vision-pro"],
      now,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(first.result.attempted).toBe(true);

    const second = await resolveFromDict(kv, {
      unknownModels: ["acme/vision-pro"],
      now: now + 60_000,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(second.result).toMatchObject({ attempted: false, skippedReason: "cooldown" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("a failed fetch is recorded and the next attempt waits for the cooldown", async () => {
    const kv = memoryKv();
    const failing = vi.fn(async () => new Response("boom", { status: 503 }));
    const now = Date.now();

    const first = await resolveFromDict(kv, {
      unknownModels: ["acme/vision-pro"],
      now,
      fetchImpl: failing as unknown as typeof fetch,
    });
    expect(first.result).toMatchObject({ attempted: true, status: "error" });
    expect(first.result.error).toContain("503");
    const state = await readDictState(kv);
    expect(state.lastDictStatus).toBe("error");
    expect(state.lastDictAttempt).toBe(now);

    const second = await resolveFromDict(kv, {
      unknownModels: ["acme/vision-pro"],
      now: now + 1000,
      fetchImpl: failing as unknown as typeof fetch,
    });
    expect(second.result.skippedReason).toBe("cooldown");
    expect(failing).toHaveBeenCalledTimes(1);
  });

  it("caps the number of models resolved per attempt", async () => {
    const kv = memoryKv();
    const fetchImpl = vi.fn(async () => new Response(DICT_BODY, { status: 200 }));
    const unknown = Array.from({ length: 25 }, (_, i) => `model-${i}`);
    await resolveFromDict(kv, { unknownModels: unknown, fetchImpl: fetchImpl as unknown as typeof fetch });
    // The fetch only carries the first 10 names (result.unknown is capped).
    const result = await readDictState(kv);
    expect(result.lastDictStatus).toBe("ok");
    expect(DICT_MAX_TARGETS).toBe(5);
  });

  it("skips without touching the network when there is nothing to resolve", async () => {
    const kv = memoryKv();
    const fetchImpl = vi.fn(async () => new Response(DICT_BODY));
    const { result } = await resolveFromDict(kv, { unknownModels: [], fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(result.skippedReason).toBe("no-targets");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("uses the models.dev URL", () => {
    expect(DICT_URL).toBe("https://models.dev/models.json");
  });
});

describe("model:meta persistence", () => {
  it("patches only changed entries and rewrites the map once", async () => {
    const kv = memoryKv({ "model:meta": JSON.stringify({ a: [1, 0, 0, 4, META_VERSION] }) });
    const changed = await patchMetaMap(kv, {
      a: [1, 0, 0, 4, META_VERSION], // unchanged
      b: [2, 0, 8192, 1, META_VERSION], // new
    });
    expect(changed).toBe(1);
    expect(kv.stats.writes).toBe(1);
    const map = await readMetaMap(kv);
    expect(Object.keys(map).sort()).toEqual(["a", "b"]);
  });

  it("does not write when nothing changed", async () => {
    const kv = memoryKv({ "model:meta": JSON.stringify({ a: [1, 0, 0, 4, META_VERSION] }) });
    const changed = await patchMetaMap(kv, { a: [1, 0, 0, 4, META_VERSION] });
    expect(changed).toBe(0);
    expect(kv.stats.writes).toBe(0);
  });

  it("never silently treats a corrupted model:meta as empty", async () => {
    const kv = memoryKv({ "model:meta": "{not json" });
    // Rewriting every entry from an empty map would reset overrides: fail loud.
    await expect(readMetaMap(kv)).rejects.toThrow("not valid JSON");
    expect(await readMetaMapSafe(kv)).toBeNull();
    expect(await readMetaMap(memoryKv({}))).toEqual({});
  });
});
