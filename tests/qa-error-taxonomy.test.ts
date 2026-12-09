import { describe, expect, it } from "vitest";
import { classifyError, describeError, isRetryableClassification } from "@/admin/providerTest";

/**
 * The error-codes brief: `other_error` must be the rare fallback, the genie-4
 * case must read model_not_supported, and retryability is per classification.
 */
describe("error taxonomy", () => {
  it("the live genie-4 answer is model_not_supported, not other_error", () => {
    const text = '{"error":{"message":"Gemini Error (400): models/genie-4 is only available through the Interactions API"}}';
    expect(classifyError(400, text)).toBe("model_not_supported");
    expect(isRetryableClassification("model_not_supported")).toBe(false);
  });

  it.each([
    [503, "upstream overloaded", "unavailable"],
    [503, "service unavailable", "unavailable"],
    [502, "", "unavailable"],
    [504, "", "timeout"],
    [408, "Request timeout", "timeout"],
    [400, "maximum context length exceeded", "invalid_request"],
    [400, "too many tokens for this model", "invalid_request"],
    [400, "messages: field required", "invalid_request"],
    [404, "unknown model", "model_not_found"],
    [403, "permission denied for this resource", "no_access"],
    [429, "rate limit reached", "quota_exceeded"],
    [402, "insufficient funds", "payment_required"],
  ])("classifies %s %j as %s", (status, text, expected) => {
    expect(classifyError(status as number, text as string)).toBe(expected);
  });

  it("a model-support message wins over the generic 400 bucket", () => {
    expect(classifyError(400, "this model is not supported for this endpoint")).toBe("model_not_supported");
  });

  it("retryability follows the classification", () => {
    for (const c of ["timeout", "unavailable", "quota_exceeded"] as const) expect(isRetryableClassification(c)).toBe(true);
    for (const c of ["model_not_supported", "model_not_found", "no_access", "payment_required", "invalid_request", "other_error"] as const) {
      expect(isRetryableClassification(c)).toBe(false);
    }
  });

  it("describeError carries the uniform shape", () => {
    const d = describeError(503, "overloaded", "raw body");
    expect(d).toMatchObject({ status: 503, classification: "unavailable", retryable: true, upstream: "raw body" });
  });
});
