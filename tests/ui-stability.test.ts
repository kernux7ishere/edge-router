import { describe, expect, it } from "vitest";
import {
  assignTargetIds,
  moveItem,
  newTargetId,
  targetKey,
  toPersistedTargets,
} from "../web/src/lib/comboTargets";

/**
 * Editor-only row ids for combo targets: they keep reorderable rows keyed
 * stably, and must never reach the API payload.
 */

const makeIds = () => {
  let n = 0;
  return () => `id-${++n}`;
};

describe("combo target ids", () => {
  it("assigns a unique id to every legacy target", () => {
    const targets = [
      { provider: "openai", model: "gpt-4o", priority: 1 },
      { provider: "openai", model: "gpt-4o", priority: 2 }, // duplicate model
    ];
    const out = assignTargetIds(targets, makeIds());
    expect(out.map((t) => t.uiId)).toEqual(["id-1", "id-2"]);
    // Persisted fields are preserved.
    expect(out[0]).toMatchObject({ provider: "openai", model: "gpt-4o", priority: 1 });
  });

  it("keeps existing ids and replaces duplicates / empties", () => {
    const targets = [
      { provider: "a", model: "m", uiId: "keep" },
      { provider: "b", model: "m", uiId: "keep" },
      { provider: "c", model: "m", uiId: "" },
      { provider: "d", model: "m" },
    ];
    const out = assignTargetIds(targets, makeIds());
    expect(out.map((t) => t.uiId)).toEqual(["keep", "id-1", "id-2", "id-3"]);
  });

  it("keeps ids stable across a reorder", () => {
    const targets = assignTargetIds(
      [
        { provider: "a", model: "m" },
        { provider: "b", model: "m" },
        { provider: "c", model: "m" },
      ],
      makeIds()
    );
    const moved = moveItem(targets, 0, 1);
    expect(moved.map((t) => t.provider)).toEqual(["b", "a", "c"]);
    expect(moved.map((t) => t.uiId)).toEqual(["id-2", "id-1", "id-3"]);
    // Keys follow the rows, not their position.
    expect(moved.map((t, i) => targetKey(t, i))).toEqual(["id-2", "id-1", "id-3"]);
  });

  it("moveItem out of range returns the same array", () => {
    const items = [1, 2];
    expect(moveItem(items, 0, -1)).toBe(items);
    expect(moveItem(items, 1, 1)).toBe(items);
  });

  it("strips uiId from the API payload and renumbers priorities", () => {
    const payload = toPersistedTargets([
      { provider: "a", model: "m1", priority: 1, uiId: "x" },
      { provider: "b", model: "m2", priority: 2, uiId: "y", weight: 3 },
    ]);
    expect(payload).toEqual([
      { provider: "a", model: "m1", priority: 1 },
      { provider: "b", model: "m2", priority: 2, weight: 3 },
    ]);
    for (const target of payload) expect("uiId" in target).toBe(false);
    // JSON round-trip (what actually goes over the wire) has no id either.
    expect(JSON.stringify(payload)).not.toContain("uiId");
  });

  it("newTargetId returns distinct values", () => {
    const ids = new Set(Array.from({ length: 50 }, () => newTargetId()));
    expect(ids.size).toBe(50);
  });

  it("targetKey falls back to the index for id-less rows", () => {
    expect(targetKey({}, 3)).toBe("#3");
    expect(targetKey({ uiId: "abc" }, 3)).toBe("abc");
  });
});
