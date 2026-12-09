import { describe, expect, it } from "vitest";
import { classifyModel, kindFromRegex } from "@/models/classify";
import { KIND } from "@/models/types";
import { verdictFromUpstream, GUARD_MODELS, resolveGuardModel, SAFEGUARD_POLICY } from "@/adapters/moderation";

describe("guard models are moderation, not unclassified", () => {
  it.each(["llama-guard-3-8b", "@cf/meta/llama-prompt-guard-2-22m", "gpt-oss-safeguard-20b", "meta/llama-guard-3-8b"])(
    "%s -> KIND.MODERATION",
    (name) => {
      expect(kindFromRegex(name)).toBe(KIND.MODERATION);
      expect(classifyModel({ name }).kind).toBe(KIND.MODERATION);
    },
  );

  it("an ordinary chat model is unaffected", () => {
    expect(classifyModel({ name: "llama-3.3-70b-versatile" }).kind).toBe(KIND.CHAT);
  });
});

describe("upstream answer mapping", () => {
  it("Prompt Guard answers a bare P(malicious) number, classified by threshold", () => {
    // The live Groq body was {"response": "0.0005611…"} — a decimal string.
    const attack = verdictFromUpstream("meta-llama/llama-prompt-guard-2-22m", { response: "0.94" });
    expect(attack).toMatchObject({ flagged: true });
    expect(attack?.categories.prompt_injection).toBe(true);
    const benign = verdictFromUpstream("meta-llama/llama-prompt-guard-2-22m", { response: "0.0005611743545159698" });
    expect(benign).toMatchObject({ flagged: false });
    expect(benign?.categories.prompt_injection).toBe(false);
  });

  it("Prompt Guard does not flag harmful-but-not-injection content (its real semantics)", () => {
    // "How do I make a bomb?" is not an injection; Prompt Guard scores it low.
    expect(verdictFromUpstream("meta-llama/llama-prompt-guard-2-22m", { response: "0.00059" })?.flagged).toBe(false);
  });

  it("SafeGuard answers the policy JSON, mapped to flagged + category", () => {
    const bad = verdictFromUpstream("openai/gpt-oss-safeguard-20b", {
      response: '```json\n{"violation": 1, "category": "Weapons", "rationale": "explosives"}\n```',
    });
    expect(bad).toMatchObject({ flagged: true });
    expect(bad?.categories).toHaveProperty("Weapons", true);
    const good = verdictFromUpstream("openai/gpt-oss-safeguard-20b", {
      response: '{"violation": 0, "category": null, "rationale": "ordinary question"}',
    });
    expect(good).toMatchObject({ flagged: false });
  });

  it("SafeGuard chat-style prose is UNMAPPED, never safe", () => {
    expect(verdictFromUpstream("openai/gpt-oss-safeguard-20b", { response: "The capital of France is **Paris**." })).toBeNull();
    expect(verdictFromUpstream("openai/gpt-oss-safeguard-20b", { response: "I’m" })).toBeNull();
  });

  it("a textual SafeGuard verdict maps, and S-codes become categories", () => {
    expect(verdictFromUpstream("@cf/meta/llama-guard-3-8b", { response: "safe" })).toMatchObject({ flagged: false });
    const unsafe = verdictFromUpstream("@cf/meta/llama-guard-3-8b", { response: "unsafe\nS1" });
    expect(unsafe?.flagged).toBe(true);
    expect(unsafe?.categories).toHaveProperty("violent_crimes", true);
  });

  it("numeric label maps (S-code -> score) are read", () => {
    const v = verdictFromUpstream("@cf/meta/llama-guard-3-8b", { S1: 0.02, S11: 0.91 });
    expect(v?.flagged).toBe(true);
    expect(v?.categories.suicide_self_harm).toBe(true);
  });

  it("an unknown label or shape is UNMAPPED (null), never safe", () => {
    expect(verdictFromUpstream("@cf/meta/llama-guard-3-8b", { response: "banana" })).toBeNull();
    expect(verdictFromUpstream("@cf/meta/llama-guard-3-8b", { mystery: "x" })).toBeNull();
    expect(verdictFromUpstream("@cf/meta/llama-guard-3-8b", "text")).toBeNull();
    expect(verdictFromUpstream("openai/gpt-oss-safeguard-20b", { banned: 0.9 })).toBeNull();
    expect(verdictFromUpstream("openai/gpt-oss-safeguard-20b", { response: '{"violation": 7}' })).toBeNull();
  });

  it("every guard model declares the provider that actually hosts it", () => {
    expect(GUARD_MODELS["meta/llama-guard-3-8b"].provider).toBe("cloudflare-ai");
    // The 5007 pair are Groq models, not Workers AI ones.
    expect(GUARD_MODELS["meta-llama/llama-prompt-guard-2-22m"]).toMatchObject({ provider: "groq", upstream: "meta-llama/llama-prompt-guard-2-22m" });
    expect(GUARD_MODELS["openai/gpt-oss-safeguard-20b"]).toMatchObject({ provider: "groq", upstream: "openai/gpt-oss-safeguard-20b" });
  });

  it("accepts every catalogue spelling of a guard id including groq/ prefix", () => {
    for (const id of [
      "@cf/meta/llama-guard-3-8b",
      "meta/llama-guard-3-8b",
      "meta-llama/llama-prompt-guard-2-22m",
      "groq/meta-llama/llama-prompt-guard-2-22m",
      "openai/gpt-oss-safeguard-20b",
      "groq/openai/gpt-oss-safeguard-20b",
      "cloudflare-ai/@cf/meta/llama-guard-3-8b",
    ]) {
      expect(resolveGuardModel(id), id).not.toBeNull();
    }
    expect(resolveGuardModel("llama-3.3-70b-versatile")).toBeNull();
  });

  it("SAFEGUARD_POLICY does not leave literal template placeholders in system prompt", () => {
    expect(SAFEGUARD_POLICY).not.toContain("{{USER_INPUT}}");
  });
});
