/**
 * `POST /v1/decide` — decision models (clef-omni) through the native Workers AI
 * binding. No provider cascade: the model exists on one provider only.
 */

/** Cloudflare's input format only accepts typed questions in this shape. */
export const DECISION_MODEL = "@cf/cloudflare/clef-omni";
export const DECISION_BINDING_NAME = "clef-omni";

/** clef-omni pricing: $0.15 / 1M input tokens, 0 output (Workers AI docs). */
export const DECISION_INPUT_PER_MILLION = 0.15;

export type DecisionQuestionType = "noul" | "choice" | "score";

export interface DecisionQuestion {
  type: DecisionQuestionType;
  instructions: string;
  criteria?: Record<string, string> | string[];
}

export interface DecisionRequest {
  model: string;
  state: unknown;
  questions: Record<string, DecisionQuestion>;
  images?: unknown[];
  audio?: unknown[];
  videos?: unknown[];
}

const MAX_QUESTIONS = 64;
const MAX_IMAGES = 4;
const MAX_AUDIO = 4;
const MAX_VIDEOS = 2;
/** Per-question caps: the binding bills every character as input tokens. */
export const MAX_INSTRUCTIONS_CHARS = 4096;
export const MAX_CRITERIA_ENTRIES = 64;
const MAX_CRITERIA_LABEL_CHARS = 4096;

const notString = (value: unknown): boolean => typeof value !== "string" || value.trim() === "";

/** A 400-shaped validation failure naming the offending field. */
export interface DecisionError {
  message: string;
  code: string;
}

/**
 * Validates the request before it ever reaches the binding. Cloudflare answers a
 * malformed payload with an opaque 5006 ("required properties at '/' are
 * 'model,state,questions'"), so the field is named here instead.
 */
export function validateDecisionRequest(
  body: Partial<DecisionRequest>,
): { ok: true; request: DecisionRequest } | { ok: false; error: DecisionError } {
  if (notString(body.model)) {
    return { ok: false, error: { message: "Field 'model' is required (e.g. '@cf/cloudflare/clef-omni').", code: "model_required" } };
  }
  const model = (body.model as string).trim();
  if (normalizeDecisionModelId(model) !== DECISION_MODEL) {
    return {
      ok: false,
      error: { message: `Model '${model}' is not a decision model; use '${DECISION_MODEL}'.`, code: "model_not_decision" },
    };
  }
  if (!("state" in body) || body.state === undefined || body.state === null || body.state === "") {
    return { ok: false, error: { message: "Field 'state' is required (a string or JSON value).", code: "state_required" } };
  }
  if (typeof body.state === "object" && !Array.isArray(body.state) && Object.keys(body.state as object).length === 0) {
    return { ok: false, error: { message: "Field 'state' must not be an empty object.", code: "state_invalid" } };
  }

  const questions = body.questions;
  if (!questions || typeof questions !== "object" || Array.isArray(questions)) {
    return {
      ok: false,
      error: { message: "Field 'questions' must be an object map of id -> question.", code: "questions_invalid" },
    };
  }
  const ids = Object.keys(questions);
  if (ids.length === 0 || ids.length > MAX_QUESTIONS) {
    return {
      ok: false,
      error: { message: `Field 'questions' must have 1-${MAX_QUESTIONS} entries (got ${ids.length}).`, code: "questions_invalid" },
    };
  }
  for (const id of ids) {
    const q = (questions as Record<string, unknown>)[id];
    const field = `questions.${id}`;
    if (!q || typeof q !== "object" || Array.isArray(q)) {
      return { ok: false, error: { message: `${field} must be an object.`, code: "question_invalid" } };
    }
    const question = q as Partial<DecisionQuestion>;
    if (question.type !== "noul" && question.type !== "choice" && question.type !== "score") {
      return {
        ok: false,
        error: {
          message: `${field}.type must be "noul", "choice" or "score" (got ${JSON.stringify(question.type)}).`,
          code: "question_invalid",
        },
      };
    }
    if (notString(question.instructions)) {
      return { ok: false, error: { message: `${field}.instructions is required.`, code: "question_invalid" } };
    }
    if ((question.instructions as string).length > MAX_INSTRUCTIONS_CHARS) {
      return {
        ok: false,
        error: {
          message: `${field}.instructions exceeds ${MAX_INSTRUCTIONS_CHARS} characters.`,
          code: "question_invalid",
        },
      };
    }
    if (question.type === "choice") {
      const criteria = question.criteria;
      if (!criteria || typeof criteria !== "object" || Array.isArray(criteria) || Object.keys(criteria).length === 0) {
        return {
          ok: false,
          error: {
            message: `${field}.criteria must be an object map (option -> description) for a "choice" question.`,
            code: "question_invalid",
          },
        };
      }
      const entries = Object.entries(criteria as Record<string, unknown>);
      if (entries.length > MAX_CRITERIA_ENTRIES) {
        return {
          ok: false,
          error: {
            message: `${field}.criteria accepts at most ${MAX_CRITERIA_ENTRIES} entries (got ${entries.length}).`,
            code: "question_invalid",
          },
        };
      }
      if (entries.some(([, value]) => typeof value !== "string" || value.length > MAX_CRITERIA_LABEL_CHARS)) {
        return {
          ok: false,
          error: {
            message: `${field}.criteria values must be strings of at most ${MAX_CRITERIA_LABEL_CHARS} characters.`,
            code: "question_invalid",
          },
        };
      }
    }
    if (question.type === "score") {
      const criteria = question.criteria;
      if (!Array.isArray(criteria) || criteria.length === 0 || criteria.some((label) => notString(label))) {
        return {
          ok: false,
          error: {
            message: `${field}.criteria must be a non-empty array of level labels for a "score" question.`,
            code: "question_invalid",
          },
        };
      }
      if (criteria.length > MAX_CRITERIA_ENTRIES) {
        return {
          ok: false,
          error: {
            message: `${field}.criteria accepts at most ${MAX_CRITERIA_ENTRIES} entries (got ${criteria.length}).`,
            code: "question_invalid",
          },
        };
      }
      if ((criteria as string[]).some((label) => label.length > MAX_CRITERIA_LABEL_CHARS)) {
        return {
          ok: false,
          error: {
            message: `${field}.criteria labels must be at most ${MAX_CRITERIA_LABEL_CHARS} characters.`,
            code: "question_invalid",
          },
        };
      }
    }
  }

  // Media is forwarded when present; the binding rejects unsupported shapes, so
  // an oversized list is refused here with a readable message.
  const mediaCheck = (list: unknown[] | undefined, max: number, name: string) => {
    if (list === undefined) return null;
    if (!Array.isArray(list)) return `Field '${name}' must be an array.`;
    if (list.length > max) return `Field '${name}' accepts at most ${max} item(s).`;
    return null;
  };
  for (const [list, max, name] of [
    [body.images, MAX_IMAGES, "images"],
    [body.audio, MAX_AUDIO, "audio"],
    [body.videos, MAX_VIDEOS, "videos"],
  ] as const) {
    const error = mediaCheck(list, max, name);
    if (error) return { ok: false, error: { message: error, code: "media_invalid" } };
  }

  return {
    ok: true,
    request: {
      model,
      state: body.state,
      questions: questions as Record<string, DecisionQuestion>,
      ...(body.images ? { images: body.images } : {}),
      ...(body.audio ? { audio: body.audio } : {}),
      ...(body.videos ? { videos: body.videos } : {}),
    },
  };
}

/** The payload handed to `env.AI.run("@cf/cloudflare/clef-omni", …)`. */
export function decisionBindingInput(request: DecisionRequest): Record<string, unknown> {
  return {
    model: DECISION_BINDING_NAME,
    state: request.state,
    questions: request.questions,
    ...(request.images ? { images: request.images } : {}),
    ...(request.audio ? { audio: request.audio } : {}),
    ...(request.videos ? { videos: request.videos } : {}),
  };
}

/** Input tokens reported by the binding, or 0 when absent. */
export function decisionInputTokens(result: unknown): number {
  const usage = (result as { usage?: { input_tokens?: unknown } } | null)?.usage;
  const tokens = usage?.input_tokens;
  return typeof tokens === "number" && Number.isFinite(tokens) && tokens > 0 ? Math.floor(tokens) : 0;
}

/** True when the request's model is the decision model. */
/**
 * Canonical id of a decision model regardless of the string form the client
 * sent (`clef-omni`, `cloudflare/clef-omni`, `cloudflare-ai/@cf/cloudflare/
 * clef-omni`, …) — the same normalisation chat applies (P1-R2).
 */
export function normalizeDecisionModelId(model: string | undefined): string {
  let id = (model || "").trim().toLowerCase();
  if (id.startsWith("cloudflare-ai/")) id = id.slice("cloudflare-ai/".length);
  // `cloudflare/clef-omni` (no @cf) is the vendor form of the same model.
  if (id.startsWith("cloudflare/") && !id.startsWith("cloudflare/@cf/")) id = id.slice("cloudflare/".length);
  if (!id.startsWith("@cf/")) id = `@cf/cloudflare/${id}`;
  return id;
}

export function isDecisionModel(model: string | undefined): boolean {
  const id = (model || "").trim();
  return id === DECISION_MODEL || id === DECISION_BINDING_NAME || id === `cloudflare-ai/${DECISION_MODEL}`;
}
