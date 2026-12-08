import { describe, expect, it } from "vitest";
import { KIND_BITS, SRC_UNCLASSIFIED, kindName, metaKindLabel } from "@web/lib/modelMeta";
import { addedValueSet, appendUnique, isValueSelected, partitionPickerItems, removeValues, wildcardValueFor } from "@web/lib/modelPicker";
import { formatModelTestError } from "@web/lib/modelTestError";
import { KEY_FORM_ERRORS, validateKeyForm } from "@web/lib/keyBudgetValidation";
import { routeFromPath } from "@web/lib/appRoutes";
import { isTransientPollError, pollBackoffMs, shouldRetryPoll } from "@web/lib/oauthPoll";

/**
 * QA-ALL round 1 P1 frontend helpers: model badge label, picker selection
 * rules, test-error unwrapping, key budget validation, route decoding, and the
 * OAuth poll retry policy.
 */

describe("metaKindLabel (P1-1)", () => {
  it("says unclassified when there is no classification data", () => {
    expect(metaKindLabel(null)).toBe("unclassified");
    expect(metaKindLabel({ kind: KIND_BITS.none, src: SRC_UNCLASSIFIED })).toBe("unclassified");
  });

  it("keeps not routable for a real kind-0 tuple", () => {
    expect(kindName(0)).toBe("not routable");
    expect(metaKindLabel({ kind: 0, src: 1 })).toBe("not routable");
    expect(metaKindLabel({ kind: 0, src: 0 })).toBe("not routable");
  });

  it("still names the decoded kind", () => {
    expect(metaKindLabel({ kind: KIND_BITS.chat, src: 2 })).toBe("chat");
    expect(metaKindLabel({ kind: KIND_BITS.chat | KIND_BITS.embedding, src: 1 })).toBe("chat, embedding");
  });
});

describe("picker selection helpers (P1-7/P1-8)", () => {
  it("compares the canonical provider/model value, not the bare model", () => {
    const set = addedValueSet(["gemini/gemini-3.8-flash"]);
    expect(isValueSelected(set, "gemini/gemini-3.8-flash")).toBe(true);
    expect(isValueSelected(set, "antigravity/gemini-3.8-flash")).toBe(false);
  });

  it("selects a provider wildcard by its full value", () => {
    const set = addedValueSet(["river/*"]);
    expect(isValueSelected(set, wildcardValueFor("river"))).toBe(true);
    expect(isValueSelected(set, "river")).toBe(false);
    expect(isValueSelected(set, "river/deepseek-ai/x")).toBe(false);
  });

  it("is case-insensitive and ignores blanks", () => {
    const set = addedValueSet(["Groq/llama-3.3", " ", ""]);
    expect(isValueSelected(set, "groq/LLAMA-3.3")).toBe(true);
    expect(set.size).toBe(1);
  });

  it("partitions selected first, then unselected", () => {
    const items = [
      { value: "a/one", name: "one" },
      { value: "a/two", name: "two" },
      { value: "a/three", name: "three" },
    ];
    const { added, rest } = partitionPickerItems(items, addedValueSet(["a/three", "a/one"]));
    expect(added.map((i) => i.name).sort()).toEqual(["one", "three"]);
    expect(rest.map((i) => i.name)).toEqual(["two"]);
  });

  it("adds uniquely and removes case-insensitively", () => {
    const withDup = appendUnique(["river/*"], ["river/*", "gemini/gemini-3.8-flash", "gemini/gemini-3.8-flash"]);
    expect(withDup).toEqual(["river/*", "gemini/gemini-3.8-flash"]);
    expect(removeValues(withDup, ["GEMINI/GEMINI-3.8-FLASH"])).toEqual(["river/*"]);
  });
});

describe("formatModelTestError (P1-3)", () => {
  it("unwraps nested JSON into .error.message", () => {
    const raw = JSON.stringify({
      error: { message: 'Gemini Error (404): {\n "error": { "message": "model not found" }\n}' },
    });
    const view = formatModelTestError(raw);
    expect(view.message).toBe("Gemini Error (404): model not found");
    expect(view.message).not.toContain("\n");
    expect(view.hasDetails).toBe(true);
    expect(view.details).toContain("model not found");
  });

  it("keeps a plain text prefix and the inner message on one line", () => {
    const raw = 'Upstream 502: {"error":{"message":"upstream exploded"}}';
    const view = formatModelTestError(raw);
    expect(view.message).toBe("Upstream 502: upstream exploded");
  });

  it("returns plain errors untouched without a details block", () => {
    const view = formatModelTestError("network down");
    expect(view.message).toBe("network down");
    expect(view.hasDetails).toBe(false);
  });

  it("handles empty input", () => {
    expect(formatModelTestError(undefined)).toEqual({ message: "", details: "", hasDetails: false });
  });
});

describe("validateKeyForm (P1-9)", () => {
  const ok = { rpm: "", dailyBudget: "", monthlyBudget: "" };

  it("accepts empty limits and positive numbers", () => {
    expect(validateKeyForm(ok)).toEqual({ ok: true, rpmLimit: undefined, dailyBudgetUsd: undefined, monthlyBudgetUsd: undefined });
    expect(validateKeyForm({ rpm: "60", dailyBudget: "5", monthlyBudget: "50" })).toEqual({
      ok: true,
      rpmLimit: 60,
      dailyBudgetUsd: 5,
      monthlyBudgetUsd: 50,
    });
    expect(validateKeyForm({ rpm: "", dailyBudget: "0.5", monthlyBudget: "" })).toMatchObject({ ok: true, dailyBudgetUsd: 0.5 });
  });

  it("rejects non-positive or fractional budgets", () => {
    for (const bad of ["-5", "0", "0.0", "-0.1", "abc", "1e3", "Infinity"]) {
      const res = validateKeyForm({ rpm: "", dailyBudget: bad, monthlyBudget: "" });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("budget");
    }
  });

  it("rejects RPM that is not a positive integer", () => {
    for (const bad of ["-5", "0", "1.5", "abc"]) {
      const res = validateKeyForm({ rpm: bad, dailyBudget: "", monthlyBudget: "" });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toBe(KEY_FORM_ERRORS.rpm);
    }
  });

  it("rejects a monthly cap below the daily one", () => {
    const res = validateKeyForm({ rpm: "", dailyBudget: "10", monthlyBudget: "5" });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe("monthlyBelowDaily");
  });
});

describe("routeFromPath (P1-21)", () => {
  it("decodes a provider id", () => {
    expect(routeFromPath("/providers/river-ai")).toEqual({ page: "providers", providerId: "river-ai" });
    expect(routeFromPath("/providers/river%2Fai")).toEqual({ page: "providers", providerId: "river/ai" });
  });

  it("falls back to the providers list on a malformed escape instead of throwing", () => {
    expect(() => routeFromPath("/providers/%E0%A4%A")).not.toThrow();
    expect(routeFromPath("/providers/%E0%A4%A")).toEqual({ page: "providers", providerId: null });
  });

  it("keeps the normal routes", () => {
    expect(routeFromPath("/")).toEqual({ page: "endpoint", providerId: null });
    expect(routeFromPath("/usage")).toEqual({ page: "usage", providerId: null });
    expect(routeFromPath("/nope")).toEqual({ page: "endpoint", providerId: null });
  });
});

describe("OAuth poll retry policy (P1-6)", () => {
  it("treats status 0 / fetch failures as transient", () => {
    expect(isTransientPollError({ status: 0 })).toBe(true);
    expect(isTransientPollError(new TypeError("failed to fetch"))).toBe(true);
    expect(isTransientPollError({ name: "TimeoutError" })).toBe(true);
  });

  it("never treats an HTTP verdict as transient", () => {
    expect(isTransientPollError({ status: 500 })).toBe(false);
    expect(isTransientPollError({ status: 401 })).toBe(false);
    expect(isTransientPollError({ status: 404 })).toBe(false);
  });

  it("backs off exponentially on the poll interval", () => {
    expect(pollBackoffMs(5000, 0)).toBe(5000);
    expect(pollBackoffMs(5000, 1)).toBe(5000);
    expect(pollBackoffMs(5000, 2)).toBe(10000);
    expect(pollBackoffMs(5000, 3)).toBe(20000);
    // Capped at 8x.
    expect(pollBackoffMs(5000, 10)).toBe(40000);
    // Never below one second even for a tiny server interval.
    expect(pollBackoffMs(0, 0)).toBe(1000);
  });

  it("retries a few times, then gives up", () => {
    expect(shouldRetryPoll(1)).toBe(true);
    expect(shouldRetryPoll(4)).toBe(true);
    expect(shouldRetryPoll(5)).toBe(false);
  });
});
