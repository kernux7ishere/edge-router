import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ROUTE_TTL_MS,
  coolDown,
  endpointBit,
  estimateTokens,
  fetchRoute,
  getModelList,
  getRoute,
  isCoolingDown,
  isNegativeCached,
  normalizeEndpointPath,
  peekModelName,
  pickTargets,
  readModelValue,
  readMultipartModel,
  resetRouteCaches,
  retryAfterSeconds,
  routeSupportsEndpoint,
} from "@/models/routeCache";
import type { CompiledRoute } from "@/models/compile";
import type { DictKv } from "@/models/dict";
import { KIND } from "@/models/types";

function memoryKv(seed: Record<string, string> = {}) {
  const data = new Map(Object.entries(seed));
  const stats = { reads: 0 };
  const kv = {
    data,
    stats,
    get: async (key: string) => {
      stats.reads++;
      return data.get(key) ?? null;
    },
    put: async (key: string, value: string) => {
      data.set(key, value);
    },
  } as unknown as DictKv & { data: Map<string, string>; stats: typeof stats };
  return kv;
}

const route = (over: Partial<CompiledRoute> = {}): CompiledRoute => ({
  k: KIND.CHAT,
  c: 0,
  x: 0,
  g: "m",
  t: [["groq", "m"]],
  ...over,
});

beforeEach(() => resetRouteCaches());

describe("getRoute cache", () => {
  it("reads KV once and serves the cached route afterwards", async () => {
    const kv = memoryKv({ "model:route:m": JSON.stringify(route()) });
    expect(await getRoute(kv, "m")).toMatchObject({ k: KIND.CHAT });
    expect(await getRoute(kv, "m")).toMatchObject({ k: KIND.CHAT });
    expect(kv.stats.reads).toBe(1);
  });

  it("serves a stale route and revalidates in the background (SWR)", async () => {
    const kv = memoryKv({ "model:route:m": JSON.stringify(route()) });
    await getRoute(kv, "m");
    // Expire the entry by moving the clock past the TTL.
    const waitUntil = vi.fn((p: Promise<unknown>) => p);
    const fresh = route({ k: KIND.IMAGE });
    kv.data.set("model:route:m", JSON.stringify(fresh));
    // A stale read returns the old value and schedules a refresh.
    const stale = await getRoute(kv, "m", { waitUntil }, ROUTE_TTL_MS * 2 + Date.now());
    expect(stale?.k).toBe(KIND.CHAT);
    expect(waitUntil).toHaveBeenCalledTimes(1);
    // Once the background refresh lands, the new value is served.
    await new Promise((r) => setTimeout(r, 0));
    expect((await getRoute(kv, "m"))?.k).toBe(KIND.IMAGE);
  });

  it("deduplicates concurrent misses into one KV read", async () => {
    const kv = memoryKv({ "model:route:m": JSON.stringify(route()) });
    const [a, b] = await Promise.all([getRoute(kv, "m"), getRoute(kv, "m")]);
    expect(a?.k).toBe(KIND.CHAT);
    expect(b?.k).toBe(KIND.CHAT);
    expect(kv.stats.reads).toBe(1);
  });

  it("negatively caches a missing route briefly", async () => {
    const kv = memoryKv();
    expect(await getRoute(kv, "nope")).toBeNull();
    expect(isNegativeCached("nope")).toBe(true);
    expect(isNegativeCached("nope", Date.now() + 60_000)).toBe(false);
  });

  it("returns null for a corrupted route value", async () => {
    const kv = memoryKv({ "model:route:bad": "{not json" });
    expect(await fetchRoute(kv, "bad")).toBeNull();
  });
});

describe("getModelList", () => {
  it("caches the list body for 60 s", async () => {
    const kv = memoryKv({ "model:list:all": '["{\\"id\\":\\"m\\"}"]' });
    expect(await getModelList(kv, "all")).toBe('["{\\"id\\":\\"m\\"}"]');
    expect(await getModelList(kv, "all")).toBe('["{\\"id\\":\\"m\\"}"]');
    expect(kv.stats.reads).toBe(1);
  });

  it("returns an empty list when KV has nothing", async () => {
    expect(await getModelList(memoryKv(), "chat")).toBe("[]");
  });
});

describe("endpoint bitmask", () => {
  it("maps every endpoint and normalizes the pathname", () => {
    expect(endpointBit("/v1/chat/completions")).toBe(KIND.CHAT);
    expect(endpointBit("/chat/completions")).toBe(KIND.CHAT);
    expect(endpointBit("/v1/decisions/")).toBe(KIND.DECISION);
    expect(endpointBit("/v1/rerank")).toBe(KIND.RERANK);
    expect(endpointBit("/v1/embeddings")).toBe(KIND.EMBEDDING);
    expect(endpointBit("/v1/audio/speech")).toBe(KIND.TTS);
    expect(endpointBit("/v1/unknown")).toBe(0);
    expect(normalizeEndpointPath("/v1/models/")).toBe("/v1/models");
  });

  it("rejects a route whose kind does not cover the endpoint", () => {
    const chat = route();
    expect(routeSupportsEndpoint(chat, "/v1/chat/completions")).toBe(true);
    expect(routeSupportsEndpoint(chat, "/v1/rerank")).toBe(false);
    const rerank = route({ k: KIND.RERANK });
    expect(routeSupportsEndpoint(rerank, "/v1/rerank")).toBe(true);
    expect(routeSupportsEndpoint(rerank, "/v1/chat/completions")).toBe(false);
  });
});

describe("429 cooldown", () => {
  it("clamps Retry-After between 5 s and 10 min", () => {
    const now = 1_000_000;
    coolDown("groq", "m", 1, now);
    expect(isCoolingDown("groq", "m", now + 4_999)).toBe(true);
    expect(isCoolingDown("groq", "m", now + 5_000)).toBe(false);

    coolDown("groq", "m", 60 * 60 * 10, now);
    expect(isCoolingDown("groq", "m", now + 10 * 60_000 - 1)).toBe(true);
    expect(isCoolingDown("groq", "m", now + 10 * 60_000)).toBe(false);
  });

  it("parses Retry-After as seconds or an HTTP date", () => {
    expect(retryAfterSeconds(new Headers({ "retry-after": "30" }))).toBe(30);
    const inTen = new Date(Date.now() + 10_000).toUTCString();
    const seconds = retryAfterSeconds(new Headers({ "retry-after": inTen }));
    expect(seconds).toBeGreaterThan(5);
    expect(seconds).toBeLessThanOrEqual(10);
    expect(retryAfterSeconds(new Headers())).toBeNull();
  });
});

describe("target selection", () => {
  it("skips cooled-down targets but keeps the others", () => {
    const r = route({ t: [["groq", "m"], ["cerebras", "m"]] });
    coolDown("groq", "m", 60);
    expect(pickTargets(r).map(([p]) => p)).toEqual(["cerebras"]);
  });

  it("drops targets whose known ctx cannot hold the prompt, keeping the largest", () => {
    const small = route({ x: 8_000, t: [["a", "m"], ["b", "m"]] });
    // 100 000 bytes ≈ 28 571 tokens → does not fit an 8 000-token model.
    expect(pickTargets(small, { contentLength: 100_000 })).toHaveLength(1);
    // Unknown ctx (0) is never filtered out.
    const unknown = route({ x: 0, t: [["a", "m"], ["b", "m"]] });
    expect(pickTargets(unknown, { contentLength: 4_000_000 })).toHaveLength(2);
    // A small request fits.
    expect(pickTargets(small, { contentLength: 700 })).toHaveLength(2);
  });

  it("estimates tokens from content-length", () => {
    expect(estimateTokens(0)).toBe(0);
    expect(estimateTokens(3500)).toBeCloseTo(1000, 5);
  });
});

describe("model name without parsing the body", () => {
  async function peek(bodyText: string, headBytes = 64, tailBytes = 64) {
    const request = new Request("https://x/v1/chat/completions", { method: "POST", body: bodyText });
    const { model, body } = await peekModelName(request, { headBytes, tailBytes });
    const forwarded = body ? await new Response(body).text() : "";
    return { model, forwarded };
  }

  it("reads a leading model and replays the body untouched", async () => {
    const text = JSON.stringify({ model: "deepseek-r1", messages: [{ role: "user", content: "hi" }] });
    const { model, forwarded } = await peek(text);
    expect(model).toBe("deepseek-r1");
    expect(forwarded).toBe(text);
  });

  it("forwards the whole payload when the peek does not opt into cancelling", async () => {
    // The non-chat endpoints send this body upstream: the model is at the head
    // and the >64 KB tail must survive the peek.
    const text = JSON.stringify({ model: "m", messages: [{ role: "user", content: "x".repeat(90_000) }] });
    const { model, forwarded } = await peek(text, 64, 64);
    expect(model).toBe("m");
    expect(forwarded).toBe(text);
  });

  it("cancels the stream and cuts the replay only with cancelAfterPeek", async () => {
    const cancels: string[] = [];
    const proto = ReadableStream.prototype as unknown as {
      getReader(this: ReadableStream): ReadableStreamDefaultReader<Uint8Array>;
    };
    const origGetReader = proto.getReader;
    const spy = vi.spyOn(proto, "getReader").mockImplementation(function (this: ReadableStream) {
      const reader = origGetReader.call(this);
      const origCancel = reader.cancel.bind(reader);
      reader.cancel = (reason?: unknown) => {
        cancels.push(String(reason ?? ""));
        return origCancel(reason);
      };
      return reader;
    });
    try {
      // The chat plan keeps the original request: the clone is cancelled as soon
      // as the name is known and the (unused) replay ends with an error.
      const text = JSON.stringify({ model: "m", messages: [{ role: "user", content: "x".repeat(90_000) }] });
      const request = new Request("https://x/v1/chat/completions", { method: "POST", body: text });
      const { model, body } = await peekModelName(request, { cancelAfterPeek: true });
      expect(model).toBe("m");
      expect(cancels.length).toBeGreaterThan(0);
      await expect(new Response(body!).text()).rejects.toThrow("peek_body_truncated");
    } finally {
      spy.mockRestore();
    }
  });

  it("finds a model that sits after a large message", async () => {
    const payload = JSON.stringify({
      messages: [{ role: "user", content: "x".repeat(500) }],
      model: "late-model",
      stream: true,
    });
    const { model, forwarded } = await peek(payload, 64, 200);
    expect(model).toBe("late-model");
    expect(forwarded).toBe(payload);
  });

  it("ignores a nested model key and a word inside a string", async () => {
    const text = JSON.stringify({ messages: [{ model: "nested", content: 'the "model": "fake" text' }], model: "real" });
    const { model } = await peek(text, 4096, 4096);
    expect(model).toBe("real");
  });

  it("returns null and discards the body when it has no model", async () => {
    const { model, forwarded } = await peek(JSON.stringify({ messages: [] }));
    expect(model).toBeNull();
    // No name found: the clone is cancelled instead of being replayed.
    expect(forwarded).toBe("");
  });

  it("decodes escaped model names", () => {
    expect(readModelValue('{"model":"a\\"b"}')).toBe('a"b');
    expect(readModelValue('{"x":1,"model" : "m"}')).toBe("m");
    expect(readModelValue('{"messages":[{"model":"no"}]}')).toBeNull();
  });

  it("reads the model field from a multipart body", () => {
    const body =
      '--b\r\nContent-Disposition: form-data; name="model"\r\n\r\nwhisper-large-v3\r\n--b\r\nContent-Disposition: form-data; name="file"; filename="a.mp3"\r\nContent-Type: audio/mpeg\r\n\r\n';
    expect(readMultipartModel(body)).toBe("whisper-large-v3");
    expect(readMultipartModel("--b\r\nno model here")).toBeNull();
  });
});
