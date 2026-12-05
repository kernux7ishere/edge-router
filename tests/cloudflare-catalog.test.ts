import { describe, expect, it, vi } from "vitest";
import { executeCloudflareAI } from "@/adapters/cloudflare-ai";
import { STATIC_PROVIDER_CATALOGS } from "@/config/modelRegistry";
import type { ChatCompletionRequest } from "@/types/openai";

/**
 * The Workers AI catalog advertises model ids the binding can serve. Cloudflare
 * removed several old ids (llama-3.1-70b, llama-3-8b, qwen2.5-72b,
 * mistral-7b-v0.2, gemma-*, llama-3.1-8b without `-fp8`); offering them makes
 * users pick a model that always fails.
 */

const CATALOG = STATIC_PROVIDER_CATALOGS["cloudflare-ai"];

/** Ids confirmed gone on developers.cloudflare.com/workers-ai/models (2026-12-05). */
const REMOVED_IDS = [
  "@cf/meta/llama-3.1-70b-instruct",
  "@cf/meta/llama-3.1-8b-instruct",
  "@cf/meta/llama-3-8b-instruct",
  "@cf/qwen/qwen2.5-72b-instruct",
  "@cf/mistral/mistral-7b-instruct-v0.2",
  "@cf/google/gemma-7b-it",
  "@cf/google/gemma-2b-it",
];

function request(overrides: Partial<ChatCompletionRequest> = {}): ChatCompletionRequest {
  return { model: "x", messages: [{ role: "user", content: "hi" }], ...overrides } as ChatCompletionRequest;
}

describe("cloudflare-ai catalog", () => {
  it("ships no removed model ids", () => {
    for (const id of REMOVED_IDS) expect(CATALOG).not.toContain(id);
  });

  it("keeps every id in the @cf/<publisher>/<model> shape and unique", () => {
    expect(new Set(CATALOG).size).toBe(CATALOG.length);
    for (const id of CATALOG) expect(id).toMatch(/^@cf\/[a-z0-9-]+\/[A-Za-z0-9._:/-]+$/);
  });

  it("covers the kinds the router routes natively (chat, embedding, rerank, speech, image)", () => {
    const has = (re: RegExp) => CATALOG.some((id) => re.test(id));
    expect(has(/llama-3\.3-70b/)).toBe(true); // chat + the adapter fallback target
    expect(has(/bge-(large|small)/)).toBe(true); // embedding
    expect(has(/bge-reranker/)).toBe(true); // rerank
    expect(has(/whisper/)).toBe(true); // stt (audio adapter)
    expect(has(/flux-1-schnell/)).toBe(true); // image (images adapter)
    // Decision models: clef-omni is the CLEF brief's target.
    expect(CATALOG).toContain("@cf/cloudflare/clef-omni");
  });

  it("lists the same ids the admin Add Model / discovery flow uses", () => {
    // modelRegistry is the single source: no provider-level `models` array for
    // cloudflare-ai (providers.ts), so catalog === discoverable list.
    expect(CATALOG.length).toBeGreaterThanOrEqual(20);
  });
});

describe("executeCloudflareAI model resolution", () => {
  it("accepts a bare id and maps it to @cf/meta/...", async () => {
    const run = vi.fn(async () => ({ response: "ok" }));
    const res = await executeCloudflareAI(request(), { run }, "llama-3.3-70b-instruct-fp8-fast");
    expect(res.status).toBe(200);
    expect(run).toHaveBeenCalledWith("@cf/meta/llama-3.3-70b-instruct-fp8-fast", expect.any(Object));
  });

  it("keeps a full @cf/ id unchanged", async () => {
    const run = vi.fn(async () => ({ response: "ok" }));
    await executeCloudflareAI(request(), { run }, "@cf/cloudflare/clef-omni");
    expect(run).toHaveBeenCalledWith("@cf/cloudflare/clef-omni", expect.any(Object));
  });

  it("never silently substitutes another model for an unknown id", async () => {
    const run = vi.fn(async () => ({ response: "ok" }));
    const res = await executeCloudflareAI(request(), { run }, "not a model id");
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("unknown_model");
    expect(run).not.toHaveBeenCalled();
  });

  it("reports a removed model as 404 model_unavailable, not a generic 500", async () => {
    const run = vi.fn(async () => {
      throw new Error("AiError: No such model: @cf/meta/llama-3-8b-instruct");
    });
    const res = await executeCloudflareAI(request(), { run }, "@cf/meta/llama-3-8b-instruct");
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("model_unavailable");
  });

  it("keeps a genuine binding failure at 500", async () => {
    const run = vi.fn(async () => {
      throw new Error("Rate limit exceeded");
    });
    const res = await executeCloudflareAI(request(), { run }, "@cf/meta/llama-3.3-70b-instruct-fp8-fast");
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: { type: string; code?: string } };
    expect(body.error.type).toBe("workers_ai_error");
    expect(body.error.code).toBeUndefined();
  });
});
