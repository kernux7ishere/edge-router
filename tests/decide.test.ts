import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import { invalidateCache, mutateAdminConfig } from "@/admin/store";
import {
  DECISION_BINDING_NAME,
  DECISION_MODEL,
  decisionBindingInput,
  isDecisionModel,
  validateDecisionRequest,
} from "@/decisions/decide";
import type { EnvBindings } from "@/types/provider";

/**
 * CLEF Feature 7 (`POST /v1/decisions`) + the Feature 8 kind message.
 */

function createMockEnv(extra: Record<string, unknown> = {}) {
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
    ...extra,
  } as unknown as EnvBindings;
  return { env, data };
}

const auth = { Authorization: "Bearer master-secret-1234", "Content-Type": "application/json" };

/** The verified wifi/LOS payload from the CLEF brief. */
const WIFI_PAYLOAD = {
  model: "@cf/cloudflare/clef-omni",
  state: "Khách hàng phản hồi: Mạng wifi chập chờn từ sáng nay, đèn LOS trên modem nhấp nháy đỏ.",
  questions: {
    issue_type: {
      type: "choice",
      instructions: "Phân loại nguyên nhân sự cố",
      criteria: {
        fiber_cut: "Đứt cáp quang / mất tín hiệu quang (LOS đỏ)",
        wifi_config: "Cấu hình wifi / modem",
        billing: "Vấn đề thanh toán / cước",
        other: "Nguyên nhân khác",
      },
    },
    need_technician: { type: "noul", instructions: "Có cần cử kỹ thuật viên xuống tận nhà không?" },
  },
};

function stubAI(result: unknown = { model: "clef-omni", answers: { issue_type: { choice: "fiber_cut" } }, usage: { input_tokens: 306 } }) {
  const runs: Array<{ model: string; input: any }> = [];
  const AI = {
    run: vi.fn(async (model: string, input: any) => {
      runs.push({ model, input });
      return result;
    }),
  };
  return { AI, runs };
}

beforeEach(() => invalidateCache());
afterEach(() => vi.unstubAllGlobals());

describe("decision request validation", () => {
  it("accepts the verified wifi/LOS payload", () => {
    const checked = validateDecisionRequest(WIFI_PAYLOAD as any);
    expect(checked.ok).toBe(true);
  });

  it("builds the binding payload with the bare model name", () => {
    const checked = validateDecisionRequest(WIFI_PAYLOAD as any);
    if (!checked.ok) throw new Error("valid payload rejected");
    expect(decisionBindingInput(checked.request)).toEqual({
      model: DECISION_BINDING_NAME,
      state: WIFI_PAYLOAD.state,
      questions: WIFI_PAYLOAD.questions,
    });
  });

  it("names the offending field instead of Cloudflare's 5006", () => {
    const cases: Array<[any, string]> = [
      [{ model: WIFI_PAYLOAD.model, state: "s", questions: {} }, "questions"],
      [{ ...WIFI_PAYLOAD, state: undefined }, "state"],
      [{ ...WIFI_PAYLOAD, questions: [{}] }, "questions"],
      [{ ...WIFI_PAYLOAD, questions: { q: { type: "boolean", instructions: "x" } } }, "questions.q.type"],
      [{ ...WIFI_PAYLOAD, questions: { q: { type: "choice", instructions: "x" } } }, "questions.q.criteria"],
      [{ ...WIFI_PAYLOAD, questions: { q: { type: "score", instructions: "x", criteria: "bad" } } }, "questions.q.criteria"],
      [{ ...WIFI_PAYLOAD, questions: { q: { type: "noul" } } }, "questions.q.instructions"],
      [{ ...WIFI_PAYLOAD, questions: { a: { type: "noul", instructions: "x" }, b: {} } }, "questions.b"],
      [{ ...WIFI_PAYLOAD, images: [1, 2, 3, 4, 5] }, "images"],
      [{ ...WIFI_PAYLOAD, videos: "x" }, "videos"],
    ];
    for (const [payload, field] of cases) {
      const checked = validateDecisionRequest(payload);
      expect(checked.ok).toBe(false);
      if (!checked.ok) {
        expect(checked.error.message).toContain(field);
        expect(checked.error.message).not.toContain("5006");
      }
    }
  });

  it("accepts a score question with level labels", () => {
    const checked = validateDecisionRequest({
      ...WIFI_PAYLOAD,
      questions: { severity: { type: "score", instructions: "Mức độ?", criteria: ["thấp", "trung bình", "cao"] } },
    } as any);
    expect(checked.ok).toBe(true);
  });

  it("recognises the decision model id forms", () => {
    expect(isDecisionModel(DECISION_MODEL)).toBe(true);
    expect(isDecisionModel("clef-omni")).toBe(true);
    expect(isDecisionModel(`cloudflare-ai/${DECISION_MODEL}`)).toBe(true);
    expect(isDecisionModel("llama-3.3-70b-instruct-fp8-fast")).toBe(false);
  });
});

describe("POST /v1/decisions", () => {
  it("calls the native binding and returns its answers", async () => {
    const { env } = createMockEnv();
    // `app.request` cannot see a bare `env` argument for nested handlers; the
    // binding is reachable through `c.env` only, so mount it on the mock env.
    const { AI, runs } = stubAI();
    (env as any).AI = AI;
    const res = await app.request("/v1/decisions", { method: "POST", headers: auth, body: JSON.stringify(WIFI_PAYLOAD) }, env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.object).toBe("decision");
    expect(body.model).toBe(DECISION_MODEL);
    expect(body.decision.answers.issue_type.choice).toBe("fiber_cut");
    expect(runs).toHaveLength(1);
    expect(runs[0].model).toBe(DECISION_MODEL);
    expect(runs[0].input.model).toBe(DECISION_BINDING_NAME);
    expect(runs[0].input.questions).toEqual(WIFI_PAYLOAD.questions);
  });

  it("returns 400 naming the bad field", async () => {
    const { env } = createMockEnv();
    const { AI } = stubAI();
    const res = await app.request(
      "/v1/decisions",
      { method: "POST", headers: auth, body: JSON.stringify({ ...WIFI_PAYLOAD, questions: { q: { type: "choice", instructions: "x" } } }) },
      { ...env, AI } as EnvBindings,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    expect(body.error.code).toBe("question_invalid");
    expect(body.error.message).toContain("questions.q.criteria");
    expect(AI.run).not.toHaveBeenCalled();
  });

  it("answers 404 listing the decision models for a non-decision model", async () => {
    const { env } = createMockEnv();
    const { AI } = stubAI();
    const res = await app.request(
      "/v1/decisions",
      { method: "POST", headers: auth, body: JSON.stringify({ ...WIFI_PAYLOAD, model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" }) },
      { ...env, AI } as EnvBindings,
    );
    // The unified endpoint never answers a bare 404: it names what is served.
    expect(res.status).toBe(404);
    const body = (await res.json()) as any;
    expect(body.error.code).toBe("model_not_found");
    expect(String(body.error.message)).toContain("@cf/cloudflare/clef-omni");
  });

  it("maps a binding failure to 502 (not cascade_exhausted)", async () => {
    const { env } = createMockEnv();
    const AI = { run: vi.fn(async () => { throw new Error("AiError: upstream unavailable"); }) };
    const res = await app.request("/v1/decisions", { method: "POST", headers: auth, body: JSON.stringify(WIFI_PAYLOAD) }, { ...env, AI } as EnvBindings);
    expect(res.status).toBe(502);
    const body = (await res.json()) as any;
    expect(body.error.type).toBe("workers_ai_error");
    expect(body.error.message).not.toContain("cascade_exhausted");
  });

  it("maps the binding's bad-input error to 400", async () => {
    const { env } = createMockEnv();
    const AI = { run: vi.fn(async () => { throw new Error("AiError: Bad input: required properties at '/' are 'model,state,questions'"); }) };
    const res = await app.request("/v1/decisions", { method: "POST", headers: auth, body: JSON.stringify(WIFI_PAYLOAD) }, { ...env, AI } as EnvBindings);
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.code).toBe("decision_input_invalid");
  });

  it("answers 502 when the AI binding is missing", async () => {
    const { env } = createMockEnv();
    const res = await app.request("/v1/decisions", { method: "POST", headers: auth, body: JSON.stringify(WIFI_PAYLOAD) }, env);
    expect(res.status).toBe(502);
    expect(((await res.json()) as any).error.type).toBe("workers_ai_unavailable");
  });
});

describe("chat guard names the kind (Feature 8)", () => {
  it("points a decision model at /v1/decide", async () => {
    const { env, data } = createMockEnv();
    data.set("model:meta", JSON.stringify({ "clef-omni": [32, 0, 64_000, 4, 1] }));
    data.set("model:route:clef-omni", JSON.stringify({ k: 32, c: 0, x: 64_000, g: "clef-omni", t: [["cloudflare-ai", DECISION_MODEL]] }));
    await mutateAdminConfig(env, (cfg) => {
      cfg.providerStates = { ...(cfg.providerStates || {}), "cloudflare-ai": { enabled: true } };
    });
    invalidateCache();
    const res = await app.request(
      "/v1/chat/completions",
      { method: "POST", headers: auth, body: JSON.stringify({ model: "clef-omni", messages: [{ role: "user", content: "hi" }] }) },
      env,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    expect(body.error.code).toBe("model_not_supported_on_endpoint");
    expect(body.error.message).toContain('kind "decision"');
    expect(body.error.message).toContain("POST /v1/decisions");
  });

  it("names embedding models and their endpoint", async () => {
    const { env, data } = createMockEnv();
    data.set("model:meta", JSON.stringify({ "bge-m3": [2, 0, 0, 4, 1] }));
    data.set("model:route:bge-m3", JSON.stringify({ k: 2, c: 0, x: 0, g: "bge-m3", t: [["cloudflare-ai", "@cf/baai/bge-m3"]] }));
    await mutateAdminConfig(env, (cfg) => {
      cfg.providerStates = { ...(cfg.providerStates || {}), "cloudflare-ai": { enabled: true } };
    });
    invalidateCache();
    const res = await app.request(
      "/v1/chat/completions",
      { method: "POST", headers: auth, body: JSON.stringify({ model: "bge-m3", messages: [{ role: "user", content: "hi" }] }) },
      env,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    expect(body.error.message).toContain('kind "embedding"');
    expect(body.error.message).toContain("POST /v1/embeddings");
  });
});
