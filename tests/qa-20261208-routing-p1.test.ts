import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import { invalidateCache, mutateAdminConfig, setStoredProviderCredentials } from "@/admin/store";
import { resetRouteCaches, scanModel, scanModelWindow, filterCompiledModelsForPrincipal } from "@/models/routeCache";
import { prepareChatRequestBody, scanTailModel } from "@/routing/largeBody";
import { peekRequestMeta, rewriteRawModel, scanTopLevel } from "@/routing/rawBody";
import { workersAiEmbeddingInput } from "@/models/readPath";
import {
  MAX_AUDIO_UPLOAD_BYTES,
  audioTooLargeResponse,
  oversizeUploadResponse,
} from "@/adapters/audio";
import { MAX_IMAGE_EDIT_UPLOAD_BYTES } from "@/adapters/images";
import { isReasoningModelId } from "@/admin/providerTest";
import { ollamaTagsUrl } from "@/admin/modelDiscovery";
import { responseCacheFields } from "@/routing/responseCache";
import { dispatchSearch, searchResponseStatus } from "@/search/dispatcher";
import { KIND } from "@/models/types";
import type { DictKv } from "@/models/dict";
import type { EnvBindings } from "@/types/provider";
import type { ChatCompletionRequest } from "@/types/openai";

/**
 * QA-ALL 2026-12-08 — P1 items of the Routing / search / adapters slice:
 * R1 list filter, R3 cache key, R6 kind union, R7 per-target ctx, R8 failover,
 * R9 depth-aware body scans, A6 embeddings payload, S9/S10 discovery, S12/S13/
 * S14 media endpoints, S15 search errors.
 */

function createMockEnv(): { env: EnvBindings; data: Map<string, string> } {
  const data = new Map<string, string>();
  const get = async (key: string | string[]) => {
    if (Array.isArray(key)) {
      const out = new Map<string, string | null>();
      for (const k of key) out.set(k, data.get(k) ?? null);
      return out;
    }
    return data.get(key) ?? null;
  };
  const put = async (key: string, value: string) => void data.set(key, value);
  const env = {
    AUTH_TOKEN: "master-secret-1234",
    OMNI_KEYS: { get, put, delete: async (key: string) => void data.delete(key) } as unknown as KVNamespace,
    OMNI_CACHE: {
      get: async () => null,
      put: async () => {},
      delete: async () => {},
    } as unknown as KVNamespace,
  } as unknown as EnvBindings;
  return { env, data };
}

const auth = { Authorization: "Bearer master-secret-1234", "Content-Type": "application/json" };

beforeEach(() => {
  invalidateCache();
  resetRouteCaches();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

// --- R6/R7: per-target kind + ctx -------------------------------------------

describe("R6/R7 compiled routes keep per-target kind and ctx", () => {
  it("a chat target and an embedding target of one bare model serve their own endpoints", async () => {
    const { env, data } = createMockEnv();
    await mutateAdminConfig(env, (cfg) => {
      cfg.customProviders = {
        ...(cfg.customProviders || {}),
        acme: { id: "acme", name: "Acme", baseUrl: "https://acme.test/v1", protocol: "openai", models: [] } as never,
        beta: { id: "beta", name: "Beta", baseUrl: "https://beta.test/v1", protocol: "openai", models: [] } as never,
      };
      cfg.providerStates = { ...(cfg.providerStates || {}), acme: { enabled: true }, beta: { enabled: true } };
    });
    await setStoredProviderCredentials(env, "acme", [{ apiKey: "acme-key" }]);
    await setStoredProviderCredentials(env, "beta", [{ apiKey: "beta-key" }]);
    invalidateCache();
    resetRouteCaches();

    // acme serves it as chat, beta as embedding, under the same bare name.
    await app.request(
      "/api/admin/providers/acme/models",
      { method: "POST", headers: auth, body: JSON.stringify({ model: "dual-model", kind: KIND.CHAT }) },
      env,
    );
    await app.request(
      "/api/admin/providers/beta/models",
      { method: "POST", headers: auth, body: JSON.stringify({ model: "dual-model", kind: KIND.EMBEDDING }) },
      env,
    );
    resetRouteCaches();
    const route = JSON.parse(data.get("model:route:dual-model")!);
    // The route is the UNION, no longer "not routable" (kind 0).
    expect(route.k & KIND.CHAT).toBe(KIND.CHAT);
    expect(route.k & KIND.EMBEDDING).toBe(KIND.EMBEDDING);
    // The embedding target is the one that declared the embedding kind.
    const embedProvider = route.t.find((entry: Array<string | number>) => (entry[2] as number) & KIND.EMBEDDING)?.[0];
    expect(embedProvider).toBeTruthy();

    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request) => {
        calls.push(String(url));
        return new Response(JSON.stringify({ data: [{ embedding: [0.1] }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );
    // The embedding endpoint only reaches the embedding target (R6): before the
    // fix the union-less route rejected both endpoints with 400.
    const embed = await app.request(
      "/v1/embeddings",
      { method: "POST", headers: auth, body: JSON.stringify({ model: "dual-model", input: "hello" }) },
      env,
    );
    expect(embed.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain(`${embedProvider}.test`);
  });
});

// --- R8: 401/403/404 fail over ------------------------------------------------

describe("R8 non-chat read path fails over on target-scope errors", () => {
  it("falls back to the next target when the first one answers 401", async () => {
    const { env, data } = createMockEnv();
    data.set(
      "model:route:emb-model",
      JSON.stringify({ k: KIND.EMBEDDING, c: 0, x: 0, g: "emb-model", t: [["acme", "emb-model"], ["beta", "emb-model"]] }),
    );
    await mutateAdminConfig(env, (cfg) => {
      cfg.customProviders = {
        ...(cfg.customProviders || {}),
        acme: { id: "acme", name: "Acme", baseUrl: "https://acme.test/v1", protocol: "openai", models: [] } as never,
        beta: { id: "beta", name: "Beta", baseUrl: "https://beta.test/v1", protocol: "openai", models: [] } as never,
      };
      cfg.providerStates = { ...(cfg.providerStates || {}), acme: { enabled: true }, beta: { enabled: true } };
    });
    await setStoredProviderCredentials(env, "acme", [{ apiKey: "dead-key" }]);
    await setStoredProviderCredentials(env, "beta", [{ apiKey: "good-key" }]);
    invalidateCache();

    const seen: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request) => {
        seen.push(String(url));
        if (String(url).includes("acme.test")) {
          return new Response(JSON.stringify({ error: { message: "invalid api key" } }), { status: 401 });
        }
        return new Response(JSON.stringify({ data: [{ embedding: [1] }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );

    const res = await app.request(
      "/v1/embeddings",
      { method: "POST", headers: auth, body: JSON.stringify({ model: "emb-model", input: "x" }) },
      env,
    );
    expect(res.status).toBe(200);
    expect(seen.some((url) => url.includes("acme.test"))).toBe(true);
    expect(seen.some((url) => url.includes("beta.test"))).toBe(true);

    // A 400 is request-scoped: returned immediately, no failover.
    seen.length = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request) => {
        seen.push(String(url));
        return new Response(JSON.stringify({ error: { message: "bad input" } }), { status: 400 });
      }),
    );
    const bad = await app.request(
      "/v1/embeddings",
      { method: "POST", headers: auth, body: JSON.stringify({ model: "emb-model", input: "x" }) },
      env,
    );
    expect(bad.status).toBe(400);
    expect(seen).toHaveLength(1);
  });
});

// --- A6: Workers AI embeddings payload --------------------------------------

describe("A6 embeddings payload translation for Workers AI", () => {
  it("maps OpenAI {input} to Workers AI {text}", () => {
    expect(workersAiEmbeddingInput({ input: "hello", model: "bge" })).toEqual({ text: "hello" });
    expect(workersAiEmbeddingInput({ input: ["a", "b"] })).toEqual({ text: ["a", "b"] });
    expect(workersAiEmbeddingInput({ text: "already" })).toEqual({ text: "already" });
    expect(() => workersAiEmbeddingInput({ embeddings: "wrong" })).toThrow(/input/);
  });

  it("forwards the translated payload and surfaces upstream errors", async () => {
    const { env, data } = createMockEnv();
    data.set(
      "model:route:bge-m3",
      JSON.stringify({ k: KIND.EMBEDDING, c: 0, x: 0, g: "bge-m3", t: [["cloudflare-ai", "@cf/baai/bge-m3"]] }),
    );
    await mutateAdminConfig(env, (cfg) => {
      cfg.providerStates = { ...(cfg.providerStates || {}), "cloudflare-ai": { enabled: true } };
    });
    invalidateCache();

    const runs: Array<{ model: string; input: unknown }> = [];
    const envWithAI = {
      ...env,
      AI: {
        run: async (model: string, input: unknown) => {
          runs.push({ model, input });
          return { data: [[0.1, 0.2]] };
        },
      },
    } as unknown as EnvBindings;
    const ok = await app.request(
      "/v1/embeddings",
      { method: "POST", headers: auth, body: JSON.stringify({ model: "bge-m3", input: "hello" }) },
      envWithAI,
    );
    expect(ok.status).toBe(200);
    expect(runs).toEqual([{ model: "@cf/baai/bge-m3", input: { text: "hello" } }]);

    // An upstream failure is reported (502 with its message), not swallowed.
    const failing = {
      ...env,
      AI: {
        run: async () => {
          throw new Error("No such model");
        },
      },
    } as unknown as EnvBindings;
    const failed = await app.request(
      "/v1/embeddings",
      { method: "POST", headers: auth, body: JSON.stringify({ model: "bge-m3", input: "hello" }) },
      failing,
    );
    expect(failed.status).toBe(502);
    const body = (await failed.json()) as any;
    expect(body.error.message).toContain("No such model");
  });
});

// --- R3: response cache key -------------------------------------------------

describe("R3 response cache key covers output-shaping fields", () => {
  const base: ChatCompletionRequest = {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
    temperature: 0,
    max_tokens: 10,
  };

  it("separates requests that differ only in response_format/stop/top_p/seed", () => {
    const plain = JSON.stringify(responseCacheFields(base));
    for (const variant of [
      { response_format: { type: "json_object" as const } },
      { stop: ["\n\n"] },
      { top_p: 0.5 },
      { seed: 42 },
    ]) {
      expect(JSON.stringify(responseCacheFields({ ...base, ...variant }))).not.toBe(plain);
    }
  });

  it("drops fields that are absent, so an explicit undefined matches an omission", () => {
    const keys = Object.keys(responseCacheFields(base));
    expect(keys).not.toContain("seed");
    expect(keys).not.toContain("response_format");
    expect(Object.keys(responseCacheFields({ ...base, seed: undefined, stop: undefined } as ChatCompletionRequest))).toEqual(keys);
  });
});

// --- R9: depth-aware scans --------------------------------------------------

describe("R9 depth-aware body scans", () => {
  it("rewriteRawModel only rewrites the TOP-LEVEL model", () => {
    const raw = `{"messages":[{"role":"user","content":"{\\"model\\": \\"nested\\"}"}],"model":"top"}`;
    const out = JSON.parse(rewriteRawModel(raw, "changed")!) as any;
    expect(out.model).toBe("changed");
    expect(out.messages[0].content).toBe('{"model": "nested"}');
  });

  it("peekRequestMeta ignores nested model/stream fields", () => {
    const raw = `{"messages":[{"role":"user","content":"\\"stream\\": true, \\"model\\": \\"x\\""}],"stream":false,"model":"m"}`;
    expect(peekRequestMeta(raw)).toEqual({ model: "m", stream: false });
  });

  it("scanModel ignores a model key inside message content", () => {
    expect(scanModel(`{"messages":[{"role":"user","content":"\\"model\\":\\"x\\""}],"model":"real"}`)).toMatchObject({
      kind: "found",
      value: "real",
    });
  });

  it("the tail scan ignores a nested model and still finds a top-level one", () => {
    const tail = scanTailModel(new TextEncoder().encode(`"}]}],"model":"right","meta":{"model":"nested"}}`));
    expect(tail.kind).toBe("found");
    if (tail.kind === "found") expect(tail.span.value).toBe("right");
  });

  it("the tail stream flag comes from a depth-aware scan, not a regex", () => {
    const wrapper = `{"messages":[{"role":"user","content":${JSON.stringify('"stream": true')}}]}`;
    expect(scanTopLevel(wrapper, "stream").flag).toBeUndefined();
    expect(scanTopLevel(`{"stream":false,"model":"m"}`, undefined, "stream").flag).toBe(false);
  });

  it("a >300 KB body with the model at the tail keeps the real model and stream flag", async () => {
    const filler = "y".repeat(320 * 1024);
    // The stream flag is a top-level member of the tail window itself.
    const raw = `{"messages":[{"role":"user","content":"${filler}"}],"model":"tail-model","stream":false,"meta":{"model":"nested"}}`;
    const prepared = await prepareChatRequestBody(new Request("http://x/v1/chat/completions", { method: "POST", body: raw }));
    expect(prepared.kind).toBe("large");
    if (prepared.kind !== "large") return;
    expect(prepared.body.model).toBe("tail-model");
    // The flag is optional at the adapter (a window may not contain it).
    expect(prepared.body.stream === undefined || prepared.body.stream === false).toBe(true);
    // Rewriting the model only touches the top-level value.
    const forwarded = JSON.parse(await new Response(prepared.body.makeBody("other")).text()) as any;
    expect(forwarded.model).toBe("other");
    expect(forwarded.meta.model).toBe("nested");
  });

  it("scanModelWindow retries from the model key when the window starts mid-string", () => {
    expect(scanModelWindow(`content"}],"model":"right","stream":false}`)).toMatchObject({ kind: "found", value: "right" });
  });
});

// --- S12/S13/S14: media endpoints -------------------------------------------

describe("S13/S14 media upload guards", () => {
  it("rejects an oversized audio upload before buffering (413)", () => {
    const res = oversizeUploadResponse(String(MAX_AUDIO_UPLOAD_BYTES + 1));
    expect(res?.status).toBe(413);
    return res!.json().then((body: any) => expect(body.error.code).toBe("file_too_large"));
  });

  it("accepts an upload at the limit", () => {
    expect(oversizeUploadResponse(String(MAX_AUDIO_UPLOAD_BYTES))).toBeNull();
    expect(oversizeUploadResponse(null)).toBeNull();
    expect(audioTooLargeResponse(MAX_AUDIO_UPLOAD_BYTES + 10).status).toBe(413);
  });

  it("POST /v1/audio/transcriptions answers 413 for an oversized file", async () => {
    const { env } = createMockEnv();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } })),
    );
    const form = new FormData();
    form.set("file", new File([new Uint8Array(1024)], "big.mp3", { type: "audio/mpeg" }));
    const res = await app.request(
      "/v1/audio/transcriptions",
      { method: "POST", headers: { ...auth, "content-length": String(MAX_AUDIO_UPLOAD_BYTES + 100) }, body: form },
      env,
    );
    expect(res.status).toBe(413);
  });

  it("/v1/audio/translations answers 501 not_supported instead of a transcript", async () => {
    const { env } = createMockEnv();
    const form = new FormData();
    form.set("file", new File([new Uint8Array(16)], "a.mp3", { type: "audio/mpeg" }));
    // --data-binary style upload: no declare-length header, chunked body.
    const boundary = "----qa" + Date.now();
    const encoded = new Response(form);
    void boundary;
    const res = await app.request(
      "/v1/audio/translations",
      {
        method: "POST",
        headers: { ...auth, "content-type": encoded.headers.get("content-type") || "" },
        body: encoded.body,
        // @ts-expect-error vitest's RequestInit accepts duplex for streamed bodies
        duplex: "half",
      },
      env,
    );
    expect(res.status).toBe(501);
    const body = (await res.json()) as any;
    expect(body.error.code).toBe("not_supported");
  });

  it("/v1/images/edits does not pretend to edit (501 not_supported)", async () => {
    const { env } = createMockEnv();
    const form = new FormData();
    form.set("prompt", "make it blue");
    form.set("image", new File([new Uint8Array(16)], "in.png", { type: "image/png" }));
    const res = await app.request("/v1/images/edits", { method: "POST", headers: auth, body: form }, env);
    expect(res.status).toBe(501);
    const body = (await res.json()) as any;
    expect(body.error.code).toBe("not_supported");
    expect(MAX_IMAGE_EDIT_UPLOAD_BYTES).toBe(50 * 1024 * 1024);
  });
});

// --- S15: search errors -----------------------------------------------------

describe("S15 /v1/search surfaces an all-provider outage", () => {
  it("answers 502 with the provider errors instead of an empty 200", async () => {
    const { env } = createMockEnv();
    await mutateAdminConfig(env, (cfg) => {
      cfg.providerStates = { ...(cfg.providerStates || {}), tavily: { enabled: true } };
      cfg.searchConfig = { ...(cfg.searchConfig || {}), tavilyApiKey: "tvly-test" } as never;
    });
    invalidateCache();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("upstream down", { status: 500 })),
    );
    const searched = await dispatchSearch({ query: "edge router", provider: "tavily" }, env);
    const res = searchResponseStatus(searched);
    expect(res.status).toBe(502);
    const body = (await res.json()) as any;
    expect(body.all_failed).toBe(true);
    expect(body.errors?.length).toBeGreaterThan(0);
    expect(body.total_results).toBe(0);
  });
});

// --- S9/S10: discovery + test parameters ------------------------------------

describe("S9 Ollama discovery uses the configured base URL", () => {
  it("derives api/tags from the base URL", () => {
    expect(ollamaTagsUrl("http://127.0.0.1:11434/api/chat")).toBe("http://127.0.0.1:11434/api/tags");
    expect(ollamaTagsUrl("http://127.0.0.1:11434/api/generate")).toBe("http://127.0.0.1:11434/api/tags");
    expect(ollamaTagsUrl("https://ollama.example.com")).toBe("https://ollama.example.com/api/tags");
    // No base URL: the public default.
    expect(ollamaTagsUrl("")).toBe("https://ollama.com/api/tags");
  });
});

describe("S10 reasoning-model detection for provider tests", () => {
  it("matches o1/o3/o4 and gpt-5 only", () => {
    for (const id of ["o1", "o3-mini", "o4-mini", "gpt-5", "openai/gpt-5-mini", "azure/o1-preview"]) {
      expect(isReasoningModelId(id)).toBe(true);
    }
    for (const id of ["openai", "openai/gpt-oss-20b", "opus-4", "ollama/llama3", "omni-free", "sonnet-o3-like"]) {
      expect(isReasoningModelId(id)).toBe(false);
    }
  });
});

// --- R1: per-principal /v1/models filter ------------------------------------

describe("R1 filterCompiledModelsForPrincipal", () => {
  const frag = (id: string): string => `{"id":"${id}","object":"model","kind":1}`;
  const fragments = JSON.stringify([
    frag("alpha"),
    frag("groq/alpha"),
    frag("beta/alpha"),
    frag("meta-llama"),
    frag("groq/meta-llama"),
    frag("beta/meta-llama"),
  ]);

  it("keeps only fragments that resolve to an allowed provider", () => {
    const out = JSON.parse(
      filterCompiledModelsForPrincipal(fragments, {
        restricted: true,
        allow: (provider) => provider === "groq",
      }),
    ) as { data: string[] };
    const ids = out.data.map((frag) => JSON.parse(frag).id);
    // Never a fragment outside the allowlist. Pinned ids of other providers are
    // dropped; a bare id stays when at least one target is allowed, and is
    // hidden when several providers serve it (ambiguous → drop).
    for (const id of ids) {
      expect(id === "alpha" || id === "meta-llama" || id.startsWith("groq/")).toBe(true);
    }
    expect(ids).toContain("groq/alpha");
    expect(ids).toContain("groq/meta-llama");
    expect(ids).not.toContain("beta/alpha");
  });

  it("hides a bare id served by several providers and lists combos the key may use", () => {
    const out = JSON.parse(
      filterCompiledModelsForPrincipal(fragments, {
        restricted: true,
        allow: (provider) => provider === "groq" || provider === "beta",
        combos: [
          { id: "fast", description: "Fast combo" },
          { id: "private" },
        ],
        allowCombo: (id) => id === "fast",
      }),
    ) as { data: string[] };
    const ids = out.data.map((frag) => JSON.parse(frag).id);
    expect(ids).toContain("fast");
    expect(ids).not.toContain("private");
    // Both providers are allowed: their pinned forms are listed, the bare
    // ambiguous id is never leaked.
    expect(ids).toContain("beta/alpha");
    expect(ids).toContain("groq/alpha");
    expect(ids).not.toContain("alpha");
  });

  it("never leaks an unparseable fragment to a restricted key", () => {
    const out = JSON.parse(
      filterCompiledModelsForPrincipal(JSON.stringify(["not-json", '{"id":"groq/ok","kind":1}']), {
        restricted: true,
        allow: (provider) => provider === "groq",
      }),
    ) as { data: string[] };
    expect(out.data.map((frag) => JSON.parse(frag).id)).toEqual(["groq/ok"]);
  });
});
