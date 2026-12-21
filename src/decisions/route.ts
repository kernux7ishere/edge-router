/**
 * `POST /v1/decisions` — the single decision endpoint.
 *
 * Two branches, chosen by the model id (not by the string form: the same model
 * arrives as `@cf/cloudflare/clef-omni`, `clef-omni`, `cloudflare/clef-omni` or
 * `cloudflare-ai/@cf/cloudflare/clef-omni`):
 *
 *  - clef-omni (built-in, Workers AI binding) — validated + bound here, no
 *    compiled route needed (Cloudflare serves it without one);
 *  - any other decision model — resolved through its compiled route and
 *    forwarded natively, with per-target allowlist filtering and failover.
 *
 * Both paths answer the same envelope (`{object:"decision", model, decision,
 * latency_ms}`) and the chat gate (allowlist + RPM + budget + usage).
 */

import type { Context } from "hono";
import type { AdminConfig } from "@/admin/store";
import type { AuthPrincipal } from "@/admin/auth";
import type { EnvBindings } from "@/types/provider";
import {
  DECISION_MODEL,
  decisionBindingInput,
  decisionInputTokens,
  normalizeDecisionModelId,
  validateDecisionRequest,
} from "@/decisions/decide";
import { guardApiRequest } from "@/models/readPath";
import { recordRequestUsage } from "@/routing/cascade";
import { checkWorkersAiNeuronBudget, recordWorkersAiNeurons } from "@/routing/neuronGuard";

const TEXT_ENCODER = new TextEncoder();

/** Largest `/v1/decisions` body accepted (bytes); `state` has its own cap. */
export const MAX_DECISIONS_BODY_BYTES = 256 * 1024;
export const MAX_DECISIONS_STATE_BYTES = 64 * 1024;

type DecisionCtx = Context<{
  Bindings: EnvBindings;
  Variables: { principal?: AuthPrincipal | null; adminConfig?: AdminConfig };
}>;

function errorBody(status: number, message: string, code: string, extra: Record<string, unknown> = {}): Response {
  return Response.json(
    {
      error: {
        message,
        type:
          status >= 500
            ? code === "workers_ai_unavailable" || code === "decision_failed" || code === "workers_ai_error"
              ? "workers_ai_error"
              : "api_error"
            : "invalid_request_error",
        code,
        ...extra,
      },
    },
    { status },
  );
}

/**
 * Names of the decision models the router currently serves, for a "not
 * available" answer (never a bare 404).
 */
export async function availableDecisionModels(kv: unknown): Promise<string[]> {
  const names = new Set<string>([DECISION_MODEL]);
  if (!kv) return Array.from(names);
  try {
    const { getModelList } = await import("@/models/routeCache");
    const list = await getModelList(kv as never, "decision" as never);
    const parsed = JSON.parse(list) as unknown;
    for (const entry of Array.isArray(parsed) ? parsed : []) {
      const text = typeof entry === "string" ? entry : JSON.stringify(entry);
      const match = /"id"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(text);
      if (match) {
        try {
          names.add(JSON.parse(`"${match[1]}"`) as string);
        } catch {
          names.add(match[1]);
        }
      }
    }
  } catch {
    // A missing compiled list just means only the built-in model is listed.
  }
  return Array.from(names).sort();
}

async function handleClefOmni(c: DecisionCtx, body: Record<string, unknown>): Promise<Response> {
  if (!c.env.AI) {
    return Response.json(
      { error: { message: "Cloudflare Workers AI binding (env.AI) is not configured on this Worker.", type: "workers_ai_unavailable" } },
      { status: 502 },
    );
  }
  const checked = validateDecisionRequest(body as never);
  if (!checked.ok) {
    return errorBody(400, checked.error.message, checked.error.code);
  }
  const request = checked.request;
  // Never blocks clef-omni unless the full 10,000 daily Neuron budget is exhausted.
  try {
    const budget = await checkWorkersAiNeuronBudget(c.env, "utility");
    if (!budget.allowed) {
      return errorBody(
        429,
        `Cloudflare Workers AI daily Neuron limit (${budget.dailyLimit}) exhausted.`,
        "quota_exceeded",
        { neurons_used: Math.round(budget.used), neurons_limit: budget.dailyLimit },
      );
    }
  } catch {
    // Neuron check failure must never block clef-omni.
  }
  const startedAt = Date.now();
  try {
    const result = await c.env.AI.run(DECISION_MODEL as never, decisionBindingInput(request) as never);
    const promptTokens = decisionInputTokens(result);
    const ctx = safeCtx(c);
    if (promptTokens > 0) {
      recordRequestUsage(c.env, c.get("principal"), "cloudflare-ai", promptTokens, 0, ctx);
    }
    const neuronWrite = recordWorkersAiNeurons(c.env, DECISION_MODEL, {
      promptTokens: promptTokens > 0 ? promptTokens : 1,
      completionTokens: 0,
      surface: "utility",
    }).catch(() => {});
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(neuronWrite);
    }
    return decisionEnvelope(request.model, result, startedAt);
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    const badInput = /Bad input|required properties|invalid/i.test(detail);
    return errorBody(
      badInput ? 400 : 502,
      badInput
        ? `Workers AI rejected the decision payload: ${detail}`
        : `Workers AI decision call failed: ${detail}`,
      badInput ? "decision_input_invalid" : "decision_failed",
    );
  }
}

/**
 * The canonical decision envelope:
 * `{object: "decision", model, decision, latency_ms}`.
 *
 * `decision` is the upstream answer verbatim (for clef-omni that is
 * `{answers, usage}`, see the unified-decisions brief). Clients and monitoring
 * scripts also read `answers` at the top level, so it is mirrored there when
 * the answer has one — the canonical fields are unchanged.
 */
function decisionEnvelope(model: string, decision: unknown, startedAt: number): Response {
  const envelope: Record<string, unknown> = {
    object: "decision",
    model,
    decision,
    latency_ms: Date.now() - startedAt,
  };
  if (decision && typeof decision === "object" && !Array.isArray(decision)) {
    const answers = (decision as { answers?: unknown }).answers;
    if (answers !== undefined) envelope.answers = answers;
  }
  return Response.json(envelope, { status: 200, headers: { "X-EdgeRouter-Model": model } });
}

function safeCtx(c: DecisionCtx): ExecutionContext | undefined {
  try {
    return c.executionCtx as ExecutionContext;
  } catch {
    return undefined;
  }
}

/**
 * Handles `POST /v1/decisions`. Returns `null` only for a non-decision endpoint
 * (never for a decision request: every outcome here is a JSON answer).
 */
export async function handleDecisions(c: DecisionCtx): Promise<Response> {
  // 1. Body: JSON object only.
  const declared = Number(c.req.header("Content-Length") || "");
  if (Number.isFinite(declared) && declared > MAX_DECISIONS_BODY_BYTES) {
    return errorBody(413, `Request body exceeds ${MAX_DECISIONS_BODY_BYTES} bytes`, "request_too_large", {
      limit_bytes: MAX_DECISIONS_BODY_BYTES,
    });
  }
  let raw: string;
  try {
    raw = await c.req.text();
  } catch {
    return errorBody(400, "Invalid request body", "invalid_body");
  }
  if (TEXT_ENCODER.encode(raw).length > MAX_DECISIONS_BODY_BYTES) {
    return errorBody(413, `Request body exceeds ${MAX_DECISIONS_BODY_BYTES} bytes`, "request_too_large", {
      limit_bytes: MAX_DECISIONS_BODY_BYTES,
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return errorBody(400, "Invalid JSON body", "invalid_body");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return errorBody(400, "Request body must be a JSON object", "invalid_body");
  }
  const body = parsed as Record<string, unknown>;

  // 2. Model is required (a missing model is a 400, never a 404).
  if (typeof body.model !== "string" || !body.model.trim()) {
    return errorBody(400, "Field 'model' is required (e.g. '@cf/cloudflare/clef-omni').", "model_required");
  }
  const clientModel = body.model.trim();

  // 3. Gate: allowlist + RPM + budget (same as chat), then usage later.
  const principal = c.get("principal");
  const refused = await guardApiRequest(c, clientModel, { isUtilityEndpoint: true });
  if (refused) return refused;
  const kv = c.env.OMNI_KEYS;

  // 4. Branch by model.
  if (normalizeDecisionModelId(clientModel) === DECISION_MODEL) {
    if (body.state !== undefined && body.state !== null) {
      const stateSize =
        typeof body.state === "string"
          ? TEXT_ENCODER.encode(body.state).length
          : TEXT_ENCODER.encode(JSON.stringify(body.state)).length;
      if (stateSize > MAX_DECISIONS_STATE_BYTES) {
        return errorBody(413, `Field 'state' exceeds ${MAX_DECISIONS_STATE_BYTES} bytes`, "request_too_large", {
          limit_bytes: MAX_DECISIONS_STATE_BYTES,
        });
      }
    }
    return handleClefOmni(c, { ...body, model: clientModel });
  }

  const nested = await handleCompiledDecision(c, body, clientModel);
  if (nested) return nested;
  const available = await availableDecisionModels(kv);
  return errorBody(
    404,
    `Decision model '${clientModel}' is not available. Available: ${available.join(", ")}.`,
    "model_not_found",
    { available },
  );
}

/**
 * Generic branch: a decision model resolved through its compiled route.
 * Reuses the native read path (route lookup, per-target allowlist, failover,
 * payload translation) and wraps its answer in the decision envelope.
 */
async function handleCompiledDecision(
  c: DecisionCtx,
  body: Record<string, unknown>,
  clientModel: string,
): Promise<Response | null> {
  const { dispatchCompiledDecision } = await import("@/models/readPath");
  const startedAt = Date.now();
  const native = await dispatchCompiledDecision(c as never, body, clientModel);
  if (!native) return null;
  if (!native.ok) return native;
  let decision: unknown;
  try {
    decision = await native.clone().json();
  } catch {
    decision = await native.text().catch(() => null);
  }
  return decisionEnvelope(clientModel, decision, startedAt);
}
