import { describe, expect, it } from "vitest";
import { canonicalId, routeGroup, sharedTokenPrefix, stripProviderPrefix } from "@/models/normalize";
import { classifyModel, kindFromRegex, pickFamily, RX_DECISION, RX_RERANK } from "@/models/classify";
import { CAPS, KIND, META_VERSION, SRC, fromTuple, isReclassifiable, toTuple } from "@/models/types";

/**
 * Phase 1 fixtures (spec section 11): normalization, regex classification and
 * family inheritance. All pure functions — no KV, no network.
 */

describe("canonicalId / routeGroup", () => {
  it("strips provider and vendor prefixes", () => {
    expect(stripProviderPrefix("river/deepseek-ai/DeepSeek-V4.1-Flash", ["river"])).toBe(
      "DeepSeek-V4.1-Flash",
    );
    expect(stripProviderPrefix("@cf/meta/llama-3.1-8b-instruct")).toBe("llama-3.1-8b-instruct");
    expect(canonicalId("river/deepseek-ai/DeepSeek-V4.1-Flash", ["river"])).toBe("deepseek-v4.1-flash");
    expect(canonicalId("@cf/meta/llama-3.1-8b-instruct")).toBe("llama-3.1-8b-instruct");
  });

  it("drops quantization, dates, -latest and :free for the canonical id", () => {
    expect(canonicalId("llama-3.3-70b-instruct-fp8")).toBe("llama-3.3-70b-instruct");
    expect(canonicalId("claude-3-5-sonnet-20241022")).toBe("claude-3-5-sonnet");
    expect(canonicalId("gpt-4o-mini-latest")).toBe("gpt-4o-mini");
    expect(canonicalId("deepseek/deepseek-r1:free")).toBe("deepseek-r1");
  });

  it("keeps semantic suffixes in the route group but drops quantization/tags", () => {
    expect(routeGroup("llama-3.3-70b-instruct-fp8")).toBe("llama-3.3-70b-instruct");
    expect(routeGroup("llama-3.3-70b-instruct")).toBe("llama-3.3-70b-instruct");
    expect(routeGroup("deepseek/deepseek-r1:free")).toBe("deepseek-r1");
    expect(routeGroup("gpt-4-turbo")).toBe("gpt-4-turbo");
    expect(routeGroup("gpt-4")).toBe("gpt-4");
    expect(routeGroup("deepseek-r1-distill-qwen-32b")).toBe("deepseek-r1-distill-qwen-32b");
  });

  it("groups true duplicates together and keeps real variants apart", () => {
    // Same model: only the quantization suffix differs.
    expect(routeGroup("llama-3.3-70b-instruct-fp8")).toBe(routeGroup("llama-3.3-70b-instruct"));
    // Different models: -turbo, -distill, version numbers must not merge.
    expect(routeGroup("gpt-4-turbo")).not.toBe(routeGroup("gpt-4"));
    expect(routeGroup("deepseek-r1")).not.toBe(routeGroup("deepseek-r1-distill-qwen-32b"));
    expect(routeGroup("gemini-3.8-flash")).not.toBe(routeGroup("gemini-3.9-flash"));
    expect(routeGroup("qwen-2.5-72b")).not.toBe(routeGroup("qwen-2.5-72b-instruct"));
  });

  it("computes shared token prefixes for family lookups", () => {
    // gemini.3.9.flash vs gemini.3.8.flash: "gemini" and "3" are the shared prefix.
    expect(sharedTokenPrefix("gemini-3.9-flash", "gemini-3.8-flash")).toBe(2);
    expect(sharedTokenPrefix("llama-3.3-70b-instruct", "llama-3.3-70b-instruct")).toBe(5);
    expect(sharedTokenPrefix("gpt-4o", "claude-3")).toBe(0);
  });
});

describe("kind regex fixtures", () => {
  const cases: Array<[string, number]> = [
    ["amazon.nova-pro", KIND.CHAT],
    ["nova-lite", KIND.CHAT],
    ["nova-3", KIND.STT],
    ["aura-1", KIND.TTS],
    ["whisper-large-v3-turbo", KIND.STT],
    ["speech-to-text-x", KIND.STT],
    ["text-to-speech-x", KIND.TTS],
    ["melotts", KIND.TTS],
    ["kokoro", KIND.TTS],
    ["bge-m3", KIND.EMBEDDING],
    ["text-embedding-3-small", KIND.EMBEDDING],
    ["bge-reranker-v2-m3", KIND.RERANK],
    ["cohere-rerank-v3.5", KIND.RERANK],
    ["clef", KIND.DECISION],
    ["clef-omni", KIND.DECISION],
    // Guard/moderation models are their own kind now (served by
    // /v1/moderations), not "not routable".
    ["llama-guard-3-8b", KIND.MODERATION],
    ["omni-moderation-latest", KIND.MODERATION],
    ["flux-1-schnell", KIND.IMAGE],
  ];

  it.each(cases)("%s → kind %i", (name, kind) => {
    const meta = classifyModel({ name });
    expect(meta.kind).toBe(kind);
  });

  it("puts rerank/unsupported ahead of embedding", () => {
    expect(RX_RERANK.test("bge-reranker-v2-m3")).toBe(true);
    expect(RX_DECISION.test("clef-omni")).toBe(true);
    expect(kindFromRegex("bge-reranker-v2-m3")).toBe(KIND.RERANK);
    expect(kindFromRegex("llama-guard-3-8b")).toBe(KIND.MODERATION);
  });

  it("does not match tokens inside words (boundaries)", () => {
    // "guardrail" is not the token "guard"; "nova" alone is not STT.
    expect(kindFromRegex("guardrail-x")).toBeNull();
    expect(kindFromRegex("nova-pro")).toBeNull();
    expect(kindFromRegex("island")).toBeNull();
    // "ttsx" is one token, not the token "tts".
    expect(kindFromRegex("ttsx")).toBeNull();
  });

  it("defaults to chat with src = default and unknown ctx (never 128000)", () => {
    const meta = classifyModel({ name: "some-new-model" });
    expect(meta).toMatchObject({ kind: KIND.CHAT, caps: 0, ctx: 0, src: SRC.DEFAULT });
  });
});

describe("dict-driven classification", () => {
  it("maps models.dev flags to caps (no structured_output bit)", () => {
    const meta = classifyModel({
      name: "acme/vision-pro",
      dict: { ctx: 200000, toolCall: true, reasoning: true, inputModalities: ["text", "image"] },
    });
    expect(meta.kind).toBe(KIND.CHAT);
    expect(meta.ctx).toBe(200000);
    expect(meta.src).toBe(SRC.DICT);
    expect(meta.caps & CAPS.TOOLS).toBeTruthy();
    expect(meta.caps & CAPS.VISION).toBeTruthy();
    expect(meta.caps & CAPS.REASONING).toBeTruthy();
    expect(meta.caps & CAPS.STRUCTURED_OUTPUT).toBe(0);
  });

  it("uses the dict modality only to pick a non-chat kind", () => {
    const tts = classifyModel({ name: "acme/voice-1", dict: { ctx: 0, nonChatKind: KIND.TTS } });
    expect(tts.kind).toBe(KIND.TTS);
    const img = classifyModel({ name: "acme/painter-1", dict: { ctx: 0, nonChatKind: KIND.IMAGE } });
    expect(img.kind).toBe(KIND.IMAGE);
  });

  it("decision still wins over a dict entry that says chat", () => {
    const meta = classifyModel({ name: "clef-omni", dict: { ctx: 1000, toolCall: true } });
    expect(meta.kind).toBe(KIND.DECISION);
  });

  it("override is never recomputed and wins over everything", () => {
    const meta = classifyModel({
      name: "llama-guard-3-8b",
      override: { kind: KIND.CHAT, caps: CAPS.CODING, ctx: 4096 },
      dict: { ctx: 100000 },
    });
    expect(meta).toMatchObject({ kind: KIND.CHAT, caps: CAPS.CODING, ctx: 4096, src: SRC.OVERRIDE });
    expect(isReclassifiable(meta)).toBe(false);
    expect(isReclassifiable({ src: SRC.FAMILY })).toBe(true);
    expect(isReclassifiable({ src: SRC.DICT })).toBe(false);
  });
});

describe("family inheritance", () => {
  const family = [
    { canon: "gemini-3.8-flash", kind: KIND.CHAT, caps: CAPS.TOOLS | CAPS.VISION, ctx: 1048576, src: SRC.DICT },
    { canon: "gemini-3.8-pro", kind: KIND.CHAT, caps: CAPS.TOOLS, ctx: 2097152, src: SRC.DICT },
  ];

  it("inherits caps/ctx from a sibling and records src = family", () => {
    const meta = classifyModel({
      name: "gemini-3.9-flash",
      family: family.map((entry) => ({ ...entry, src: SRC.FAMILY })),
    });
    expect(meta.kind).toBe(KIND.CHAT); // decided by the rules, not the family
    expect(meta.ctx).toBe(1048576);
    expect(meta.src).toBe(SRC.FAMILY);
    // Conservative: tools is inherited when the tail matches, vision never is.
    expect(meta.caps & CAPS.TOOLS).toBeTruthy();
    expect(meta.caps & CAPS.VISION).toBe(0);
  });

  it("inherits reasoning only when the trailing token matches (approved)", () => {
    const r1 = [
      { canon: "deepseek-r1", kind: KIND.CHAT, caps: CAPS.TOOLS | CAPS.REASONING, ctx: 65536, src: SRC.FAMILY },
    ];
    const dated = classifyModel({ name: "deepseek-r1-0528", family: r1 });
    expect(dated.caps & CAPS.REASONING).toBeTruthy();
    expect(dated.src).toBe(SRC.FAMILY);

    // Same family prefix but a different trailing token: no reasoning inherited.
    const flash = classifyModel({ name: "deepseek-r1-distill-qwen-32b", family: r1 });
    expect(flash.caps & CAPS.REASONING).toBe(0);
    expect(flash.caps & CAPS.TOOLS).toBeTruthy();
  });

  it("never inherits vision from a sibling", () => {
    const meta = classifyModel({ name: "gemini-3.9-flash", family });
    expect(meta.caps & CAPS.VISION).toBe(0);
  });

  it("never inherits a kind (a guard stays unsupported)", () => {
    const meta = classifyModel({ name: "gemini-3.9-guard", family });
    expect(meta.kind).toBe(KIND.MODERATION);
  });

  it("requires at least two shared leading tokens", () => {
    expect(pickFamily("llama-3.9-70b", KIND.CHAT, [
      { canon: "llama-3.3-70b-instruct", kind: KIND.CHAT, caps: 0, ctx: 128000, src: SRC.DICT },
    ])).toBeTruthy();
    expect(pickFamily("llama-3.9-70b", KIND.CHAT, [
      { canon: "qwen-2.5-72b", kind: KIND.CHAT, caps: 0, ctx: 32000, src: SRC.DICT },
    ])).toBeNull();
  });

  it("uses a provider-reported context length as a default-grade fallback", () => {
    const meta = classifyModel({ name: "totally-new-model", discoveredCtx: 32000 });
    expect(meta.ctx).toBe(32000);
    expect(meta.src).toBe(SRC.DEFAULT);
    expect(isReclassifiable(meta)).toBe(true);
  });

  it("keeps a catalog window as a known (family-grade) value", () => {
    const meta = classifyModel({ name: "totally-new-model", catalogCtx: 24_000 });
    expect(meta.ctx).toBe(24_000);
    // Known, not guessed: the badge does not claim a 128k default.
    expect(meta.src).toBe(SRC.FAMILY);
    expect(isReclassifiable(meta)).toBe(true);
  });

  it("a catalog window never beats a dictionary entry", () => {
    const meta = classifyModel({
      name: "m",
      catalogCtx: 8_000,
      dict: { ctx: 64_000 },
    });
    expect(meta.ctx).toBe(64_000);
    expect(meta.src).toBe(SRC.DICT);
  });
});

describe("storage tuple", () => {
  it("round-trips [kind, caps, ctx, src, v]", () => {
    const meta = classifyModel({ name: "flux-1-schnell" });
    const tuple = toTuple(meta);
    // Spec 2.4: src is the weakest source that participated; an unmatched rule
    // leaves ctx at the default, so the stored src is "default".
    expect(tuple).toEqual([KIND.IMAGE, 0, 0, SRC.DEFAULT, META_VERSION]);
    expect(fromTuple(tuple)).toMatchObject({ kind: KIND.IMAGE, src: SRC.DEFAULT });
  });

  it("rejects malformed tuples and entries from a newer META_VERSION", () => {
    expect(fromTuple([])).toBeNull();
    expect(fromTuple(["1", 0, 0, 4, META_VERSION])).toBeNull();
    expect(fromTuple([1, 0, 0, 4, META_VERSION + 1])).toBeNull();
  });
});
