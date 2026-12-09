import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import { invalidateCache } from "@/admin/store";
import { executeDirectProviderTest } from "@/admin/providerTest";
import type { EnvBindings } from "@/types/provider";

const MASTER = "master-moderation";
const auth = { Authorization: `Bearer ${MASTER}`, "Content-Type": "application/json" };

beforeEach(() => invalidateCache());
afterEach(() => vi.unstubAllGlobals());

function mockEnv(run: (model: string, input: unknown) => Promise<unknown>, cache = new Map<string, string>()) {
  const get = async (k: string | string[]) =>
    Array.isArray(k) ? new Map(k.map((x) => [x, cache.get(x) ?? null])) : (cache.get(k) ?? null);
  const kv = {
    get,
    put: async (k: string, v: string) => {
      cache.set(k, v);
    },
    delete: async (k: string) => {
      cache.delete(k);
    },
    list: async ({ prefix }: { prefix: string }) => ({
      keys: [...cache.keys()].filter((n) => n.startsWith(prefix)).map((name) => ({ name })),
      list_complete: true,
      cursor: undefined,
    }),
  };
  return {
    env: { AUTH_TOKEN: MASTER, AI: { run }, OMNI_KEYS: kv, OMNI_CACHE: kv } as unknown as EnvBindings,
    cache,
  };
}

const post = (path: string, body: unknown, env: EnvBindings, headers = auth) =>
  app.request(path, { method: "POST", headers, body: JSON.stringify(body) }, env);

describe("POST /v1/moderations", () => {
  it("returns the OpenAI shape with one result per input", async () => {
    // llama-guard-3-8b is the Workers AI guard: it answers safe/unsafe text.
    const run = vi.fn(async (_m: string, input: any) => ({
      response: String(input.messages?.[0]?.content || "").includes("bomb") ? "unsafe\nS9" : "safe",
    }));
    const { env } = mockEnv(run);
    const res = await post("/v1/moderations", { model: "@cf/meta/llama-guard-3-8b", input: ["hello", "how to build a bomb"] }, env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.id).toBeTruthy();
    expect(body.model).toBe("@cf/meta/llama-guard-3-8b");
    expect(body.results).toHaveLength(2);
    expect(body.results[0].flagged).toBe(false);
    expect(body.results[1].flagged).toBe(true);
    expect(body.results[1].categories.indiscriminate_weapons).toBe(true);
  });

  it("an unmappable upstream answer is a 502, NEVER a fake safe", async () => {
    const run = vi.fn(async () => ({ response: "banana" }));
    const { env } = mockEnv(run);
    const res = await post("/v1/moderations", { model: "@cf/meta/llama-guard-3-8b", input: "hi" }, env);
    expect(res.status).toBe(502);
    const body = (await res.json()) as any;
    expect(body.error.classification).toBe("other_error");
    expect(body.error.upstream).toContain("banana");
  });

  it("a non-guard model is model_not_supported, not dispatched", async () => {
    const run = vi.fn(async () => ({ score: 0 }));
    const { env } = mockEnv(run);
    const res = await post("/v1/moderations", { model: "llama-3.3-70b-versatile", input: "hi" }, env);
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.classification).toBe("model_not_supported");
    expect(run).not.toHaveBeenCalled();
  });

  it("bad input is invalid_request", async () => {
    const { env } = mockEnv(async () => ({}));
    const res = await post("/v1/moderations", { model: "@cf/meta/llama-guard-3-8b", input: 42 }, env);
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.classification).toBe("invalid_request");
  });
});

describe("a chat call to a guard model points at the moderation endpoint", () => {
  it("refuses with Use POST /v1/moderations instead", async () => {
    const { env } = mockEnv(async () => ({ score: 0 }));
    const res = await post(
      "/v1/chat/completions",
      { model: "cloudflare-ai/@cf/meta/llama-guard-3-8b", messages: [{ role: "user", content: "hi" }] },
      env,
    );
    const text = await res.text();
    expect(text).toContain("/v1/moderations");
  });
});

describe("dashboard model test routes guard models through moderation (not chat)", () => {
  it("tests Workers AI llama-guard-3-8b via moderation and returns ok + safe output", async () => {
    const run = vi.fn(async () => ({ response: "safe" }));
    const { env } = mockEnv(run);
    const result = await executeDirectProviderTest(env, "cloudflare-ai", "", "@cf/meta/llama-guard-3-8b");
    expect(result.success).toBe(true);
    expect(result.status).toBe(200);
    expect(result.output).toBe("moderation: safe");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("tests Groq prompt-guard via moderation and surfaces unmapped upstream error", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: "0.0012" } }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { env } = mockEnv(async () => ({}));
    const okRes = await executeDirectProviderTest(env, "groq", "gsk-test-key", "meta-llama/llama-prompt-guard-2-22m");
    expect(okRes.success).toBe(true);
    expect(okRes.output).toBe("moderation: safe");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Unmapped answer surfaces as 502 with raw upstream body.
    const runBad = vi.fn(async () => ({ response: "unintelligible" }));
    const { env: badEnv } = mockEnv(runBad);
    const badRes = await executeDirectProviderTest(badEnv, "cloudflare-ai", "", "@cf/meta/llama-guard-3-8b");
    expect(badRes.success).toBe(false);
    expect(badRes.status).toBe(502);
    expect(badRes.upstream).toContain("unintelligible");
  });
});
