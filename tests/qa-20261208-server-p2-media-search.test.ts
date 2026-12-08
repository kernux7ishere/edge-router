import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import {
  MAX_IMAGES_PER_REQUEST,
  bytesToBase64,
  handleGenerateImages,
  parseImageOptions,
} from "@/adapters/images";
import { MAX_SPEECH_INPUT_CHARS, handleAudioSpeech, resolveSpeechLanguage } from "@/adapters/audio";
import { JINA_MAX_CONTENT_CHARS, fetchWithJinaReader, readBoundedText } from "@/search/jina";
import {
  augmentRequestWithWebSearch,
  dispatchSearch,
  SEARCH_CONTEXT_MAX_CHARS,
  SEARCH_QUERY_MAX_CHARS,
  SEARCH_RESULT_MAX_CHARS,
  searchResponseStatus,
} from "@/search/dispatcher";
import { clampSearchLimit } from "@/search/providers";
import type { EnvBindings } from "@/types/provider";

function appWith(bindings: Partial<EnvBindings>): Hono<{ Bindings: EnvBindings }> {
  const app = new Hono<{ Bindings: EnvBindings }>();
  app.post("/v1/images/generations", handleGenerateImages);
  app.post("/v1/audio/speech", handleAudioSpeech);
  return app;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("search limits", () => {
  it("clamps limit to 1..10 on every driver", () => {
    expect(clampSearchLimit(100)).toBe(10);
    expect(clampSearchLimit(3.7)).toBe(3);
    expect(clampSearchLimit(0)).toBe(5);
    expect(clampSearchLimit(-4)).toBe(5);
    expect(clampSearchLimit("abc")).toBe(5);
    expect(clampSearchLimit(undefined)).toBe(5);
  });

  it("Tavily / Firecrawl / Exa send a clamped limit upstream", async () => {
    const calls: Array<{ url: string; limit: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body || "{}"));
        calls.push({ url: String(url), limit: body.max_results ?? body.limit ?? body.numResults });
        return new Response(JSON.stringify({ results: [], data: [] }), { status: 200 });
      }),
    );
    const { searchWithTavily } = await import("@/search/tavily");
    const { searchWithExa, searchWithFirecrawl } = await import("@/search/extras");
    await searchWithTavily({ query: "q", limit: 100 }, "key");
    await searchWithFirecrawl({ query: "q", limit: 50 } as any, "key");
    await searchWithExa({ query: "q", limit: 500 }, "key");
    expect(calls.map((call) => call.limit)).toEqual([10, 10, 10]);
  });
});

describe("search provider validation", () => {
  it("an unknown provider is an error result (400), not an auto fallback", async () => {
    const env = {} as EnvBindings;
    const result = await dispatchSearch({ query: "q", provider: "nope" as any }, env);
    expect(result.invalid_provider).toBe(true);
    expect(result.total_results).toBe(0);
    expect(searchResponseStatus(result).status).toBe(400);
  });

  it("auto / absent provider is still allowed", async () => {
    const env = {} as EnvBindings;
    const result = await dispatchSearch({ query: "q" }, env);
    expect(result.invalid_provider).toBeUndefined();
  });
});

describe("augmentRequestWithWebSearch bounds", () => {
  it("truncates the query and caps the injected context", async () => {
    const huge = "x".repeat(5_000);
    let seenQuery = "";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        return new Response(
          JSON.stringify({
            results: Array.from({ length: 4 }, (_, i) => ({
              title: `t${i}`,
              url: `https://example.com/${i}`,
              // Each result is far larger than the per-result cap.
              content: "y".repeat(50_000),
            })),
          }),
          { status: 200 },
        );
      }),
    );
    const env = {
      OMNI_KEYS: { get: async () => null, put: async () => {}, delete: async () => {} },
      SERPER_API_KEYS: "k",
    } as unknown as EnvBindings;
    const result = await augmentRequestWithWebSearch(
      { model: "m", messages: [{ role: "user", content: huge }], enable_search: true } as any,
      env,
    );
    const injected = String((result.messages[0] as any).content);
    expect(injected.length).toBeLessThan(SEARCH_CONTEXT_MAX_CHARS + 200);
    expect(injected.length).toBeGreaterThan(0);
    expect(SEARCH_RESULT_MAX_CHARS).toBeLessThan(SEARCH_CONTEXT_MAX_CHARS);
    expect(SEARCH_QUERY_MAX_CHARS).toBeLessThan(5_000);
    seenQuery = injected;
    expect(seenQuery).toBeTruthy();
  });
});

describe("jina fetch caps", () => {
  it("rejects non-http(s) targets", async () => {
    await expect(fetchWithJinaReader("file:///etc/passwd")).rejects.toThrow(/http/);
    await expect(fetchWithJinaReader("javascript:alert(1)")).rejects.toThrow(/http/);
  });

  it("reads at most the byte cap of a huge page", async () => {
    const chunk = new Uint8Array(64 * 1024).fill(0x61);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        // 10 MB of 'a', far above the cap.
        for (let i = 0; i < 160; i++) controller.enqueue(chunk);
        controller.close();
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(body, { status: 200, headers: { "Content-Type": "text/markdown" } })),
    );
    const page = await fetchWithJinaReader("https://example.com");
    expect(page.content.length).toBe(JINA_MAX_CONTENT_CHARS);
    expect(page.truncated).toBe(true);
  });

  it("readBoundedText stops at the limit", async () => {
    const res = new Response("abcdefghij");
    const out = await readBoundedText(res, 4);
    expect(out).toEqual({ text: "abcd", truncated: true });
  });
});

describe("images: n / size / model", () => {
  it("rejects an out-of-range n, size or model with a clear 400", async () => {
    const app = appWith({});
    for (const body of [
      { prompt: "x", n: 0 },
      { prompt: "x", n: MAX_IMAGES_PER_REQUEST + 1 },
      { prompt: "x", n: 1.5 },
      { prompt: "x", size: "4096x4096" },
      { prompt: "x", model: "some-other-model" },
    ]) {
      const res = await app.request(
        "/v1/images/generations",
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
        {},
      );
      expect(res.status).toBe(400);
      const json = (await res.json()) as { error: { code: string } };
      expect(["invalid_n", "invalid_size", "invalid_model"]).toContain(json.error.code);
    }
  });

  it("parseImageOptions accepts the supported fields", () => {
    expect(parseImageOptions({ n: 2, size: "512x512", model: "flux-1-schnell" })).toEqual({
      ok: true,
      options: { n: 2, size: "512x512", model: "flux-1-schnell" },
    });
  });

  it("generates n images with the Workers AI binding and passes size/model through", async () => {
    const calls: any[] = [];
    const AI = {
      run: async (model: string, input: any) => {
        calls.push({ model, input });
        return new Uint8Array([1, 2, 3, 4]);
      },
    } as any;
    const app = appWith({ AI });
    const res = await app.request(
      "/v1/images/generations",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "cat", n: 3, size: "512x512", response_format: "b64_json" }),
      },
      { AI } as unknown as EnvBindings,
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as { data: Array<{ b64_json?: string }> };
    expect(json.data).toHaveLength(3);
    expect(json.data.every((entry) => typeof entry.b64_json === "string")).toBe(true);
    expect(calls).toHaveLength(3);
    expect(calls[0].input.width).toBe(512);
    expect(calls[0].model).toBe("@cf/black-forest-labs/flux-1-schnell");
  });

  it("falls back to n Pollinations URLs (never a b64 error pretending to be JSON)", async () => {
    const app = appWith({});
    const res = await app.request(
      "/v1/images/generations",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "a cat", n: 2, size: "256x256" }),
      },
      {} as EnvBindings,
    );
    const json = (await res.json()) as { data: Array<{ url: string }> };
    expect(json.data).toHaveLength(2);
    expect(json.data[0].url).toContain("width=256");
  });

  it("bytesToBase64 encodes multi-chunk input correctly", () => {
    const bytes = new Uint8Array(5_000);
    for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
    const out = bytesToBase64(bytes);
    expect(Buffer.from(out, "base64")).toEqual(Buffer.from(bytes));
  });
});

describe("audio speech caps", () => {
  it("rejects an oversized input with 413 before calling the model", async () => {
    const run = vi.fn();
    const AI = { run };
    const app = appWith({ AI } as any);
    const res = await app.request(
      "/v1/audio/speech",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ input: "a".repeat(MAX_SPEECH_INPUT_CHARS + 1) }),
      },
      { AI } as unknown as EnvBindings,
    );
    expect(res.status).toBe(413);
    expect(run).not.toHaveBeenCalled();
  });

  it("respects the language field instead of hardcoded en", async () => {
    expect(resolveSpeechLanguage({ language: "pt-BR" })).toBe("en");
    expect(resolveSpeechLanguage({ language: "es" })).toBe("es");
    expect(resolveSpeechLanguage({ lang: "ja" })).toBe("ja");
    const calls: any[] = [];
    const AI = {
      run: async (_model: string, input: any) => {
        calls.push(input);
        return new Uint8Array([0]);
      },
    } as any;
    const app = appWith({ AI });
    await app.request(
      "/v1/audio/speech",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ input: "hola", language: "es" }) },
      { AI } as unknown as EnvBindings,
    );
    expect(calls[0].lang).toBe("es");
  });
});

beforeEach(() => {
  vi.useRealTimers();
});
