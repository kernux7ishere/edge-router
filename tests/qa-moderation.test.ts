import { describe, expect, it } from "vitest";
import { classifyModel, kindFromRegex } from "@/models/classify";
import { KIND } from "@/models/types";
import { verdictFromUpstream, GUARD_MODELS } from "@/adapters/moderation";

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
  it("a numeric score above 0.5 is flagged (prompt-guard shape)", () => {
    expect(verdictFromUpstream("@cf/meta/llama-prompt-guard-2-22m", { score: 0.97 })).toMatchObject({ flagged: true });
    expect(verdictFromUpstream("@cf/meta/llama-prompt-guard-2-22m", { score: 0.02 })).toMatchObject({ flagged: false });
  });

  it("a textual SafeGuard verdict maps, and S-codes become categories", () => {
    expect(verdictFromUpstream("@cf/meta/llama-guard-3-8b", { response: "safe" })).toMatchObject({ flagged: false });
    const unsafe = verdictFromUpstream("@cf/meta/llama-guard-3-8b", { response: "unsafe\nS1" });
    expect(unsafe?.flagged).toBe(true);
    expect(unsafe?.categories).toHaveProperty("violent_crimes", true);
  });

  it("numeric label maps (S-code -> score) are read", () => {
    const v = verdictFromUpstream("@cf/openai/gpt-oss-safeguard-20b", { S1: 0.02, S11: 0.91 });
    expect(v?.flagged).toBe(true);
    expect(v?.categories.suicide_self_harm).toBe(true);
  });

  it("an unknown label or shape is UNMAPPED (null), never safe", () => {
    expect(verdictFromUpstream("@cf/meta/llama-guard-3-8b", { response: "banana" })).toBeNull();
    expect(verdictFromUpstream("@cf/meta/llama-guard-3-8b", { mystery: "x" })).toBeNull();
    expect(verdictFromUpstream("@cf/meta/llama-guard-3-8b", "text")).toBeNull();
    expect(verdictFromUpstream("@cf/openai/gpt-oss-safeguard-20b", { banned: 0.9 })).toBeNull();
  });

  it("only models with a known upstream shape are dispatchable", () => {
    expect(Object.keys(GUARD_MODELS)).toEqual(
      expect.arrayContaining(["meta/llama-guard-3-8b", "meta/llama-prompt-guard-2-22m", "openai/gpt-oss-safeguard-20b"]),
    );
  });
});
