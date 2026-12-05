import { beforeEach, describe, expect, it } from "vitest";
import { applyRoutingStrategy, type TargetCandidate } from "@/routing/strategies";
import { recordTtft, resetLatencyModel } from "@/routing/latency";

/**
 * `auto-combo` / `latency`: order the combo's steps by measured TTFT, and keep
 * the configured priority until a provider has data (a cold isolate behaves
 * exactly like `priority`).
 */

const candidate = (provider: string, priority: number): TargetCandidate => ({
  provider,
  model: "m",
  priority,
  weight: 1,
  cost: 0,
});

beforeEach(() => resetLatencyModel());

describe("auto-combo strategy", () => {
  it("keeps priority order when no provider has latency data", () => {
    const stepped = [candidate("slow", 1), candidate("fast", 2), candidate("cold", 3)];
    expect(applyRoutingStrategy(stepped, "auto-combo").map((c) => c.provider)).toEqual([
      "slow",
      "fast",
      "cold",
    ]);
  });

  it("orders providers by measured TTFT", () => {
    recordTtft("a", 900);
    recordTtft("b", 120);
    recordTtft("c", 400);
    const stepped = [candidate("a", 1), candidate("b", 2), candidate("c", 3)];
    expect(applyRoutingStrategy(stepped, "auto-combo").map((c) => c.provider)).toEqual(["b", "c", "a"]);
  });

  it("keeps providers without data after the measured ones, in priority order", () => {
    recordTtft("slow", 900);
    const stepped = [candidate("unmeasured-1", 1), candidate("slow", 2), candidate("unmeasured-2", 3)];
    expect(applyRoutingStrategy(stepped, "auto-combo").map((c) => c.provider)).toEqual([
      "slow",
      "unmeasured-1",
      "unmeasured-2",
    ]);
  });

  it("smoothes samples (EWMA) so one fast spike does not flip the order", () => {
    recordTtft("a", 1000);
    recordTtft("a", 1000);
    recordTtft("a", 100); // 0.7*1000 + 0.3*100 = 730
    recordTtft("b", 800);
    const stepped = [candidate("a", 1), candidate("b", 2)];
    expect(applyRoutingStrategy(stepped, "auto-combo").map((c) => c.provider)).toEqual(["a", "b"]);
  });

  it("`latency` is an alias of auto-combo", () => {
    recordTtft("x", 50);
    recordTtft("y", 500);
    const stepped = [candidate("y", 1), candidate("x", 2)];
    expect(applyRoutingStrategy(stepped, "latency").map((c) => c.provider)).toEqual(["x", "y"]);
  });

  it("does not reorder untouched strategies", () => {
    recordTtft("x", 50);
    recordTtft("y", 500);
    const stepped = [candidate("y", 1), candidate("x", 2)];
    expect(applyRoutingStrategy(stepped, "priority").map((c) => c.provider)).toEqual(["y", "x"]);
  });
});
