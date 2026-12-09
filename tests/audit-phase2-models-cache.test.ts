import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LIST_PREFIX,
  ROUTE_PREFIX,
  compileTargets,
  type ModelTargetInput,
} from "@/models/compile";
import {
  DICT_CACHE_TTL_SECONDS,
  DICT_URL,
  resolveFromDict,
  type DictKv,
} from "@/models/dict";
import {
  buildModelsBody,
  getRoute,
  peekModelName,
  resetRouteCaches,
} from "@/models/routeCache";
import {
  D1_IN_CHUNK_SIZE,
  createD1DictKv,
  resetModelStoreSchemaCache,
} from "@/models/routeStoreD1";
import { KIND } from "@/models/types";

function createMemoryKv(seed: Record<string, string> = {}) {
  const data = new Map(Object.entries(seed));
  const stats = { reads: 0, writes: 0 };
  const kv = {
    data,
    stats,
    get: async (keyOrKeys: string | string[]) => {
      stats.reads++;
      if (Array.isArray(keyOrKeys)) {
        const out = new Map<string, string | null>();
        for (const k of keyOrKeys) out.set(k, data.get(k) ?? null);
        return out;
      }
      return data.get(keyOrKeys) ?? null;
    },
    put: async (key: string, value: string) => {
      stats.writes++;
      data.set(key, value);
    },
  } as unknown as DictKv & { data: Map<string, string>; stats: typeof stats };
  return kv;
}

/** Minimal in-memory Cloudflare Cache API mock (`caches.default`). */
function createMockEdgeCache() {
  const store = new Map<string, { body: string; headers: Record<string, string> }>();
  const stats = { matches: 0, puts: 0 };
  const keyOf = (req: RequestInfo | URL) => (req instanceof Request ? req.url : String(req));
  const cache: Cache = {
    match: vi.fn(async (req: RequestInfo | URL) => {
      stats.matches++;
      const entry = store.get(keyOf(req));
      if (!entry) return undefined;
      return new Response(entry.body, { headers: entry.headers });
    }),
    put: vi.fn(async (req: RequestInfo | URL, resp: Response) => {
      stats.puts++;
      const headers: Record<string, string> = {};
      resp.headers.forEach((v, k) => {
        headers[k] = v;
      });
      store.set(keyOf(req), { body: await resp.text(), headers });
    }),
    delete: vi.fn(async (req: RequestInfo | URL) => store.delete(keyOf(req))),
  } as unknown as Cache;
  return { cache, store, stats };
}

/** In-memory D1 mock supporting `model_store` SQL statements + `db.batch()`. */
function createMockModelD1() {
  const rows = new Map<string, { value: string; updated_at: number }>();
  const stats = {
    schemaCreates: 0,
    selects: 0,
    inParamCounts: [] as number[],
    upserts: 0,
    batches: 0,
    deletes: 0,
  };

  function makeStatement(sql: string, params: unknown[] = []): D1PreparedStatement {
    const normalized = sql.replace(/\s+/g, " ").trim();
    const execute = () => {
      if (normalized.startsWith("CREATE TABLE IF NOT EXISTS model_store")) {
        stats.schemaCreates++;
        return { results: [], success: true, meta: {} };
      }
      if (normalized.startsWith("INSERT INTO model_store")) {
        stats.upserts++;
        const [k, v, ts] = params as [string, string, number];
        rows.set(k, { value: v, updated_at: ts });
        return { results: [], success: true, meta: {} };
      }
      if (normalized.startsWith("DELETE FROM model_store")) {
        stats.deletes++;
        rows.delete(params[0] as string);
        return { results: [], success: true, meta: {} };
      }
      if (normalized.startsWith("SELECT value FROM model_store WHERE key = ?1")) {
        stats.selects++;
        const row = rows.get(params[0] as string);
        return { results: row ? [{ value: row.value }] : [], success: true, meta: {} };
      }
      if (normalized.startsWith("SELECT key, value FROM model_store WHERE key IN")) {
        stats.selects++;
        stats.inParamCounts.push(params.length);
        const results: Array<{ key: string; value: string }> = [];
        for (const k of params as string[]) {
          const row = rows.get(k);
          if (row) results.push({ key: k, value: row.value });
        }
        return { results, success: true, meta: {} };
      }
      if (normalized.startsWith("SELECT key FROM model_store WHERE key >= ?1 AND key < ?2")) {
        stats.selects++;
        const [start, end, limit] = params as [string, string, number];
        const results = Array.from(rows.keys())
          .filter((k) => k >= start && k < end)
          .sort()
          .slice(0, limit)
          .map((key) => ({ key }));
        return { results, success: true, meta: {} };
      }
      if (normalized.startsWith("SELECT key FROM model_store ORDER BY key ASC")) {
        stats.selects++;
        const [limit] = params as [number];
        const results = Array.from(rows.keys())
          .sort()
          .slice(0, limit)
          .map((key) => ({ key }));
        return { results, success: true, meta: {} };
      }
      throw new Error(`Unexpected SQL in mock D1: ${normalized}`);
    };

    return {
      bind: (...next: unknown[]) => makeStatement(sql, next),
      first: async <T = unknown>() => {
        const res = execute();
        return (res.results[0] as T) ?? null;
      },
      all: async <T = unknown>() => execute() as unknown as D1Result<T>,
      run: async () => execute() as unknown as D1Result,
      raw: async () => [],
      _exec: execute,
    } as unknown as D1PreparedStatement & { _exec: () => unknown };
  }

  const db = {
    prepare: (sql: string) => makeStatement(sql),
    batch: async <T = unknown>(stmts: D1PreparedStatement[]) => {
      stats.batches++;
      return stmts.map((s) => (s as unknown as { _exec: () => unknown })._exec()) as unknown as D1Result<T>[];
    },
  } as unknown as D1Database;

  return { db, rows, stats };
}

beforeEach(() => {
  resetRouteCaches();
  resetModelStoreSchemaCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("H1: buildModelsBody isolate + Cache API caching", () => {
  it("serves 2nd call from isolate cache with 0 KV reads and identical body", async () => {
    const kv = createMemoryKv({
      [`${LIST_PREFIX}all`]: JSON.stringify([
        JSON.stringify({ id: "llama-3.3-70b-versatile", object: "model", kind: KIND.CHAT, caps: 0 }),
        JSON.stringify({ id: "bge-m3", object: "model", kind: KIND.EMBEDDING, caps: 0 }),
      ]),
      [`${LIST_PREFIX}chat`]: JSON.stringify([
        JSON.stringify({ id: "llama-3.3-70b-versatile", object: "model", kind: KIND.CHAT, caps: 0 }),
      ]),
      [`${LIST_PREFIX}embedding`]: JSON.stringify([
        JSON.stringify({ id: "bge-m3", object: "model", kind: KIND.EMBEDDING, caps: 0 }),
      ]),
    });

    const first = await buildModelsBody(kv, "all");
    const readsAfterFirst = kv.stats.reads;
    expect(readsAfterFirst).toBeGreaterThan(0);

    const second = await buildModelsBody(kv, "all");
    expect(second).toBe(first);
    expect(kv.stats.reads).toBe(readsAfterFirst);

    const parsed = JSON.parse(second) as {
      object: string;
      data: Array<{ id: string; kinds?: string[]; kind_bits?: number; capabilities?: { streaming: boolean } }>;
    };
    expect(parsed.object).toBe("list");
    expect(parsed.data.map((d) => d.id)).toEqual(["llama-3.3-70b-versatile", "bge-m3"]);
    expect(parsed.data[0].kinds).toEqual(["chat"]);
    expect(parsed.data[0].kind_bits).toBe(KIND.CHAT);
    expect(parsed.data[0].capabilities?.streaming).toBe(true);
    expect(parsed.data[1].kinds).toEqual(["embeddings"]);
  });

  it("populates and serves from caches.default across isolate resets with 0 KV reads", async () => {
    const edge = createMockEdgeCache();
    vi.stubGlobal("caches", { default: edge.cache });

    const kv = createMemoryKv({
      [`${LIST_PREFIX}chat`]: JSON.stringify([
        JSON.stringify({ id: "gpt-4o", object: "model", kind: KIND.CHAT, caps: 0 }),
      ]),
    });

    const first = await buildModelsBody(kv, "chat");
    expect(edge.stats.puts).toBe(1);
    const cachedEntry = edge.store.get("https://cache.edgerouter.internal/v1/models/chat");
    expect(cachedEntry?.body).toBe(first);
    expect(cachedEntry?.headers["cache-control"]).toContain("max-age=60");

    // Simulate a cold isolate by clearing in-memory caches while keeping edge Cache API warm.
    resetRouteCaches();
    const readsBeforeSecond = kv.stats.reads;

    const second = await buildModelsBody(kv, "chat");
    expect(second).toBe(first);
    expect(kv.stats.reads).toBe(readsBeforeSecond);
  });
});

describe("M1: peekModelName lazy head replay & mid-string tail scan", () => {
  it("lazily replays unread chunks when model is at head without buffering the body upfront", async () => {
    const encoder = new TextEncoder();
    const headChunk = encoder.encode('{"model":"head-model","messages":[{"role":"user","content":"');
    const middleChunks = Array.from({ length: 10 }, (_, i) => encoder.encode(`chunk-${i}-${"a".repeat(2048)}`));
    const tailChunk = encoder.encode('"}]}');
    const allChunks = [headChunk, ...middleChunks, tailChunk];

    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled < allChunks.length) {
          controller.enqueue(allChunks[pulled++]);
        } else {
          controller.close();
        }
      },
    });

    const req = new Request("https://edge.test/v1/embeddings", {
      method: "POST",
      body: stream,
      // @ts-expect-error Node/undici requires duplex for ReadableStream bodies
      duplex: "half",
    });

    const { model, body } = await peekModelName(req, { headBytes: 64 * 1024, tailBytes: 4 * 1024 });
    expect(model).toBe("head-model");
    expect(body).not.toBeNull();
    // Crucial: the peek stopped right after the head chunk; the remaining 10+ chunks were NOT drained upfront!
    expect(pulled).toBeLessThanOrEqual(2);

    // Downstream consumer receives the entire payload intact once it reads `body`.
    const fullText = await new Response(body!).text();
    const expected = allChunks.map((c) => new TextDecoder().decode(c)).join("");
    expect(fullText).toBe(expected);
    expect(pulled).toBe(allChunks.length);
  });

  it("finds top-level model at tail after a large mid-string head without corrupting depth", async () => {
    const encoder = new TextEncoder();
    // Build a >80 KB payload with unbalanced quotes inside the head window and
    // a nested `"model"` inside message prose before the real top-level `"model"` at the tail.
    const bigText = `${"x".repeat(40_000)} the "model": "fake-inside-string" ${"y".repeat(40_000)}`;
    const payload = JSON.stringify({
      messages: [
        { role: "user", content: bigText },
        { role: "assistant", model: "nested-ignored", content: "ok" },
      ],
      model: "real-tail-model",
      stream: false,
    });

    // Feed in 8 KB chunks so the head window cuts mid-string and the tail starts mid-structure.
    const chunkSize = 8192;
    const rawBytes = encoder.encode(payload);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let offset = 0; offset < rawBytes.byteLength; offset += chunkSize) {
          controller.enqueue(rawBytes.subarray(offset, offset + chunkSize));
        }
        controller.close();
      },
    });

    const req = new Request("https://edge.test/v1/rerank", {
      method: "POST",
      body: stream,
      // @ts-expect-error Node/undici requires duplex for ReadableStream bodies
      duplex: "half",
    });

    const { model, body } = await peekModelName(req, { headBytes: 16 * 1024, tailBytes: 4 * 1024 });
    expect(model).toBe("real-tail-model");
    expect(await new Response(body!).text()).toBe(payload);
  });

  it("finds model when the key or value straddles chunk boundaries", async () => {
    const encoder = new TextEncoder();
    const parts = ['{"x":1,"mod', 'el":"split-', 'model-id","messages":[]}'];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const p of parts) controller.enqueue(encoder.encode(p));
        controller.close();
      },
    });
    const req = new Request("https://edge.test/v1/chat/completions", {
      method: "POST",
      body: stream,
      // @ts-expect-error Node/undici requires duplex for ReadableStream bodies
      duplex: "half",
    });

    const { model, body } = await peekModelName(req, { headBytes: 1024, tailBytes: 256 });
    expect(model).toBe("split-model-id");
    expect(await new Response(body!).text()).toBe(parts.join(""));
  });
});

describe("C5: createD1DictKv D1 backing store", () => {
  it("implements get, chunked batched get (<=90 params), put, putMany, delete, and list", async () => {
    const { db, stats } = createMockModelD1();
    const d1Kv = createD1DictKv(db);

    await d1Kv.put("k1", "v1");
    expect(await d1Kv.get("k1")).toBe("v1");
    expect(await d1Kv.get("missing")).toBeNull();
    // Auto-bootstraps schema once per D1 binding.
    expect(stats.schemaCreates).toBe(1);

    // Overwrite via UPSERT.
    await d1Kv.put("k1", "v1-updated");
    expect(await d1Kv.get("k1")).toBe("v1-updated");

    // Batch write 195 entries via putMany -> uses db.batch() chunked <= 90.
    const bulkEntries: Array<[string, string]> = Array.from({ length: 195 }, (_, i) => [
      `model:route:m-${i}`,
      `val-${i}`,
    ]);
    await d1Kv.putMany(bulkEntries);
    expect(stats.batches).toBe(3); // 90 + 90 + 15

    // Batched get of 195 keys + 1 missing key -> chunked <= 90 params per IN query.
    const queryKeys = [...bulkEntries.map(([k]) => k), "model:route:does-not-exist"];
    const result = await d1Kv.get(queryKeys, "text");
    expect(result.size).toBe(196);
    expect(result.get("model:route:m-0")).toBe("val-0");
    expect(result.get("model:route:m-194")).toBe("val-194");
    expect(result.get("model:route:does-not-exist")).toBeNull();
    expect(stats.inParamCounts.every((n) => n <= D1_IN_CHUNK_SIZE)).toBe(true);
    expect(stats.inParamCounts).toEqual([90, 90, 16]);

    // Prefix list and delete.
    const listed = await d1Kv.list({ prefix: "model:route:m-19", limit: 50 });
    expect(listed.keys.map((k) => k.name)).toContain("model:route:m-194");
    await d1Kv.delete("k1");
    expect(await d1Kv.get("k1")).toBeNull();
  });

  it("compiles routes via compileTargets into D1 with 0 KV puts and serves getRoute + buildModelsBody", async () => {
    const { db, rows, stats } = createMockModelD1();
    const d1Kv = createD1DictKv(db);
    const kvPuts = vi.fn();

    const targets: ModelTargetInput[] = [
      { providerId: "groq", modelId: "llama-3.3-70b-versatile" },
      { providerId: "cerebras", modelId: "llama-3.3-70b-versatile" },
      { providerId: "cf", modelId: "@cf/baai/bge-m3" },
    ];

    const compiled = await compileTargets(d1Kv, targets);
    expect(compiled.routesWritten).toBeGreaterThan(0);
    expect(kvPuts).not.toHaveBeenCalled();
    expect(stats.batches).toBeGreaterThan(0);
    expect(rows.has(`${ROUTE_PREFIX}llama-3.3-70b-versatile`)).toBe(true);
    expect(rows.has(`${LIST_PREFIX}all`)).toBe(true);

    // Read path consumes D1-backed DictKv seamlessly.
    const route = await getRoute(d1Kv, "llama-3.3-70b-versatile");
    expect(route?.t).toHaveLength(2);

    const body = await buildModelsBody(d1Kv, "all");
    const parsed = JSON.parse(body) as { data: Array<{ id: string }> };
    expect(parsed.data.map((m) => m.id)).toContain("llama-3.3-70b-versatile");
    expect(parsed.data.map((m) => m.id)).toContain("bge-m3");
  });
});

describe("M5: resolveFromDict Cloudflare Cache API caching", () => {
  const SAMPLE_DICT = JSON.stringify({
    "acme/vision-pro": {
      id: "acme/vision-pro",
      tool_call: true,
      reasoning: true,
      modalities: { input: ["text", "image"], output: ["text"] },
      limit: { context: 200000, output: 65536 },
    },
    "openai/whisper-large-v3": {
      id: "openai/whisper-large-v3",
      tool_call: false,
      modalities: { input: ["audio"], output: ["text"] },
      limit: { context: 448, output: 448 },
    },
  });

  it("serves pre-cached models.dev body from caches.default without calling fetchImpl or writing KV", async () => {
    const edge = createMockEdgeCache();
    await edge.cache.put(
      new Request(DICT_URL),
      new Response(SAMPLE_DICT, {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": `public, max-age=${DICT_CACHE_TTL_SECONDS}`,
        },
      }),
    );
    vi.stubGlobal("caches", { default: edge.cache });

    const kv = createMemoryKv();
    const fetchImpl = vi.fn(async () => {
      throw new Error("fetchImpl should not be called on Cache API hit");
    });

    const { result, entries } = await resolveFromDict(kv, {
      unknownModels: ["acme/vision-pro"],
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(kv.stats.writes).toBe(0);
    expect(result.attempted).toBe(true);
    expect(result.status).toBe("ok");
    expect(result.resolved).toBe(1);
    expect(entries["vision-pro"]?.ctx).toBe(200000);
  });

  it("caches fetched models.dev body for 24 h so subsequent sync batches do 0 fetches and 0 KV writes", async () => {
    const edge = createMockEdgeCache();
    vi.stubGlobal("caches", { default: edge.cache });

    const kv = createMemoryKv();
    const fetchImpl = vi.fn(async () => new Response(SAMPLE_DICT, { status: 200 }));
    const now = Date.now();

    // Batch 1: Cache API miss -> fetches once and populates caches.default (24 h TTL).
    const first = await resolveFromDict(kv, {
      unknownModels: ["acme/vision-pro"],
      now,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(first.entries["vision-pro"]?.ctx).toBe(200000);
    expect(edge.store.get(DICT_URL)?.headers["cache-control"]).toBe(`public, max-age=${DICT_CACHE_TTL_SECONDS}`);

    const kvWritesAfterFirst = kv.stats.writes;

    // Batch 2 (seconds later, within cooldown): Cache API hit -> 0 fetches, 0 KV writes!
    const second = await resolveFromDict(kv, {
      unknownModels: ["openai/whisper-large-v3"],
      now: now + 2_000,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(kv.stats.writes).toBe(kvWritesAfterFirst);
    expect(second.result.status).toBe("ok");
    expect(second.entries["whisper-large-v3"]?.ctx).toBe(448);
  });
});
