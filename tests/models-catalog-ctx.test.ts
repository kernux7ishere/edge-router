import { describe, expect, it } from "vitest";
import { familyContext } from "@/config/modelRegistry";
import { enabledTargets } from "@/admin/modelRoutes";

/**
 * The write path takes the provider's own `context_length` when the dictionary
 * or an override has no window (`src = default`). A catalog without it leaves
 * every badge at "ctx ?".
 */
const ctxOf = (modelId: string) => familyContext(modelId);

describe("catalog context windows", () => {
  it("every chat/decision model of the default catalog has a known window", () => {
    // `enrichModelMetadata` is the single lookup the write path and /v1/models
    // share; 0 means "unknown" and is only acceptable for non-text surfaces.
    const missing = enabledTargets({ providerStates: {} } as never).filter((target) => {
      const ctx = ctxOf(target.modelId);
      if (ctx > 0) return false;
      const bare = target.modelId.toLowerCase();
      // Moderation classifiers never return text, so they need no chat window.
      if (/guard|moderation|safeguard/.test(bare)) return false;
      // Pure input-sized surfaces (embedding/rerank/asr/tts/image).
      return !/(bge|embed|rerank|whisper|nova-|aura-|melotts|flux|stable-diffusion|embeddinggemma|sdxl)/.test(bare);
    });
    expect(missing.map((m) => m.modelId)).toEqual([]);
  });

  it("Workers AI models expose the documented windows", () => {
    // The docs give 24k for the fp8-fast variant (the full model is larger).
    expect(ctxOf("@cf/meta/llama-3.3-70b-instruct-fp8-fast")).toBe(24_000);
    expect(ctxOf("@cf/deepseek-ai/deepseek-v4.1-flash-1017")).toBeGreaterThanOrEqual(1_000_000);
    expect(ctxOf("@cf/baai/bge-m3")).toBeGreaterThan(0);
  });
});
