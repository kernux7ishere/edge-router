import { describe, expect, it } from "vitest";
import { CAP_BITS, KIND_BITS } from "@web/lib/modelMeta";
import {
  disableCandidates,
  isTestableMeta,
  setCapBit,
  testableModels,
  unknownCaps,
  type MetaLookup,
} from "@web/lib/modelTesting";

/**
 * Rules for the provider model list UI: what "Test Models" may send and what
 * "Disable failed models" may disable, plus the override cap bit helpers.
 */

const metaOf: Record<string, number> = {
  "gpt-4o": KIND_BITS.chat,
  "text-embedding-3-small": KIND_BITS.embedding,
  "router-model": KIND_BITS.decision,
  "dall-e-3": KIND_BITS.image,
  "llama-guard-3-8b": KIND_BITS.moderation,
  "gpt-4o-all": KIND_BITS.chat | KIND_BITS.embedding,
};

const metaFor: MetaLookup = (providerId, modelId) => {
  const kind = metaOf[`${providerId}/${modelId}`] ?? metaOf[modelId];
  return kind === undefined ? null : { kind };
};

describe("isTestableMeta", () => {
  it("allows chat, moderation, and unclassified rows", () => {
    expect(isTestableMeta(null)).toBe(true);
    expect(isTestableMeta({ kind: KIND_BITS.chat })).toBe(true);
    expect(isTestableMeta({ kind: KIND_BITS.moderation })).toBe(true);
  });

  it("rejects non-chat kinds and combined kinds", () => {
    expect(isTestableMeta({ kind: KIND_BITS.embedding })).toBe(false);
    expect(isTestableMeta({ kind: KIND_BITS.decision })).toBe(false);
    expect(isTestableMeta({ kind: KIND_BITS.chat | KIND_BITS.embedding })).toBe(false);
    expect(isTestableMeta({ kind: KIND_BITS.none })).toBe(false);
  });
});

describe("testableModels", () => {
  it("filters embedding/decision/image rows and keeps chat, moderation, and unclassified ones", () => {
    const picked = testableModels(
      ["gpt-4o", "text-embedding-3-small", "router-model", "dall-e-3", "llama-guard-3-8b", "unknown-model"],
      "openai",
      metaFor,
    );
    expect(picked).toEqual(["gpt-4o", "llama-guard-3-8b", "unknown-model"]);
  });

  it("returns an empty list when undefined (Test all)", () => {
    expect(testableModels(undefined, "openai", metaFor)).toEqual([]);
  });
});

describe("disableCandidates", () => {
  it("excludes non-chat failures so a valid embedding row is never disabled", () => {
    const failures = [
      { model: "gpt-4o", status: 404 },
      { model: "text-embedding-3-small", status: 404 },
      { model: "router-model", status: 400 },
      { model: "unknown-model", status: 404 },
    ];
    expect(disableCandidates(failures, "openai", metaFor).map((r) => r.model)).toEqual([
      "gpt-4o",
      "unknown-model",
    ]);
  });
});

describe("override cap bits", () => {
  const knownBits =
    CAP_BITS.tools | CAP_BITS.vision | CAP_BITS.reasoning | CAP_BITS.coding | CAP_BITS.structured_output;

  it("toggles coding and structured_output bits", () => {
    expect(setCapBit(0, CAP_BITS.coding, true)).toBe(8);
    expect(setCapBit(8, CAP_BITS.coding, false)).toBe(0);
    expect(setCapBit(0, CAP_BITS.structured_output, true)).toBe(16);
  });

  it("preserves unknown bits when a known bit changes", () => {
    const withUnknown = CAP_BITS.tools | 64;
    const next = setCapBit(withUnknown, CAP_BITS.coding, true);
    expect(next & 64).toBe(64);
    expect(next & CAP_BITS.tools).toBe(CAP_BITS.tools);
    expect(next & CAP_BITS.coding).toBe(CAP_BITS.coding);
    expect(unknownCaps(withUnknown, knownBits)).toBe(64);
    expect(unknownCaps(CAP_BITS.vision, knownBits)).toBe(0);
  });
});
