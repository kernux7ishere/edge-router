import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import { MAX_DECISIONS_BODY_BYTES as MAX_DECIDE_BODY_BYTES, MAX_DECISIONS_STATE_BYTES as MAX_DECIDE_STATE_BYTES } from "@/decisions/route";
import { invalidateCache } from "@/admin/store";
import { MAX_CRITERIA_ENTRIES, MAX_INSTRUCTIONS_CHARS, validateDecisionRequest } from "@/decisions/decide";
import type { EnvBindings } from "@/types/provider";

/**
 * `/v1/decide` must refuse oversized payloads before they reach Workers AI:
 * a 413 for the body / `state`, and a 400 for an oversized question.
 */

function createMockEnv() {
  const data = new Map<string, string>();
  const env = {
    AUTH_TOKEN: "master-secret-1234",
    OMNI_KEYS: {
      get: async (k: string) => data.get(k) ?? null,
      put: async (k: string, v: string) => {
        data.set(k, v);
      },
      delete: async (k: string) => {
        data.delete(k);
      },
    } as unknown as KVNamespace,
    OMNI_CACHE: {
      get: async () => null,
      put: async () => {},
      delete: async () => {},
    } as unknown as KVNamespace,
    AI: { run: vi.fn(async () => ({ answers: {}, usage: { input_tokens: 10 } })) },
  } as unknown as EnvBindings;
  return { env, data };
}

const auth = { Authorization: "Bearer master-secret-1234", "Content-Type": "application/json" };

const baseBody = (overrides: Record<string, unknown> = {}) => ({
  model: "@cf/cloudflare/clef-omni",
  state: "short state",
  questions: {
    q: {
      type: "choice",
      instructions: "pick one",
      criteria: { a: "A", b: "B" },
    },
  },
  ...overrides,
});

beforeEach(() => invalidateCache());
afterEach(() => vi.unstubAllGlobals());

describe("/v1/decide size limits", () => {
  it("exports the limits", () => {
    expect(MAX_DECIDE_BODY_BYTES).toBe(256 * 1024);
    expect(MAX_DECIDE_STATE_BYTES).toBe(64 * 1024);
  });

  it("rejects a body over 256 KB with 413", async () => {
    const { env } = createMockEnv();
    const body = JSON.stringify(baseBody({ s: "x".repeat(MAX_DECIDE_BODY_BYTES) }));
    const res = await app.request("/v1/decisions", { method: "POST", headers: auth, body }, env);
    expect(res.status).toBe(413);
    const json = (await res.json()) as any;
    expect(json.error.code).toBe("request_too_large");
    expect(json.error.limit_bytes).toBe(MAX_DECIDE_BODY_BYTES);
    expect((env.AI as any).run).not.toHaveBeenCalled();
  });

  it("rejects a state over 64 KB with 413", async () => {
    const { env } = createMockEnv();
    const body = JSON.stringify(baseBody({ state: "s".repeat(MAX_DECIDE_STATE_BYTES + 1) }));
    expect(body.length).toBeLessThan(MAX_DECIDE_BODY_BYTES);
    const res = await app.request("/v1/decisions", { method: "POST", headers: auth, body }, env);
    expect(res.status).toBe(413);
    const json = (await res.json()) as any;
    expect(json.error.code).toBe("request_too_large");
    expect(json.error.limit_bytes).toBe(MAX_DECIDE_STATE_BYTES);
  });

  it("rejects an object state over 64 KB with 413", async () => {
    const { env } = createMockEnv();
    const body = JSON.stringify(baseBody({ state: { blob: "z".repeat(MAX_DECIDE_STATE_BYTES) } }));
    const res = await app.request("/v1/decisions", { method: "POST", headers: auth, body }, env);
    expect(res.status).toBe(413);
  });

  it("still accepts a normal payload", async () => {
    const { env } = createMockEnv();
    const res = await app.request("/v1/decisions", {
      method: "POST",
      headers: auth,
      body: JSON.stringify(baseBody()),
    }, env);
    expect(res.status).toBe(200);
  });

  it("rejects instructions over 4 KB with 400", async () => {
    const checked = validateDecisionRequest(
      baseBody({
        questions: {
          q: { type: "noul", instructions: "i".repeat(MAX_INSTRUCTIONS_CHARS + 1) },
        },
      }) as any,
    );
    expect(checked.ok).toBe(false);
    if (!checked.ok) expect(checked.error.message).toMatch(/instructions exceeds/);
  });

  it("rejects choice criteria with more than 64 entries with 400", async () => {
    const criteria: Record<string, string> = {};
    for (let i = 0; i <= MAX_CRITERIA_ENTRIES; i++) criteria[`c${i}`] = `option ${i}`;
    const checked = validateDecisionRequest(
      baseBody({ questions: { q: { type: "choice", instructions: "pick", criteria } } }) as any,
    );
    expect(checked.ok).toBe(false);
    if (!checked.ok) expect(checked.error.message).toMatch(/at most 64 entries/);
  });

  it("rejects score criteria with more than 64 labels with 400", async () => {
    const labels = Array.from({ length: MAX_CRITERIA_ENTRIES + 1 }, (_, i) => `level ${i}`);
    const checked = validateDecisionRequest(
      baseBody({ questions: { q: { type: "score", instructions: "score", criteria: labels } } }) as any,
    );
    expect(checked.ok).toBe(false);
  });
});
