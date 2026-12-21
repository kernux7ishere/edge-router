/**
 * POST /v1/moderations — OpenAI-compatible moderation for guard models.
 *
 * Request:  { model: string, input: string | string[] }
 * Response: { id, model, results: [{ flagged, categories, category_scores }] }
 *           (one result per input, in order)
 *
 * Gating is the SAME as chat (`guardApiRequest`: allowlist + RPM + budget +
 * revocation), and usage goes through the SAME writer as chat
 * (`recordUsage`), so there is one accounting path — never a second one.
 */
import type { Context } from "hono";
import type { EnvBindings } from "@/types/provider";
import { guardApiRequest } from "@/models/readPath";
import { recordRequestUsage } from "@/routing/cascade";
import type { AuthPrincipal } from "@/admin/auth";
import { runWorkersAiModeration } from "@/adapters/moderation";

type ModerationCtx = Context<{
  Bindings: EnvBindings;
  Variables: { principal?: AuthPrincipal | null };
}>;

interface ModerationRequest {
  model?: unknown;
  input?: unknown;
}

function errorBody(status: number, message: string, classification: string, extra: Record<string, unknown> = {}) {
  return Response.json(
    {
      error: {
        message,
        // Keep the public `type` values the API already uses.
        type: status === 403 ? "forbidden" : status === 400 ? "invalid_request_error" : "api_error",
        classification,
        retryable: extra.retryable ?? false,
        ...extra,
      },
    },
    { status },
  );
}

/** Rough prompt-token estimate for usage pricing (no tokenizer in Workers). */
function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export async function handleModerations(c: ModerationCtx): Promise<Response> {
  let raw: string;
  try {
    raw = await c.req.text();
  } catch {
    return errorBody(400, "Invalid request body", "invalid_request");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return errorBody(400, "Invalid JSON body", "invalid_request");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return errorBody(400, "Request body must be a JSON object", "invalid_request");
  }
  const body = parsed as ModerationRequest;
  if (typeof body.model !== "string" || !body.model.trim()) {
    return errorBody(400, "Field 'model' is required.", "invalid_request");
  }
  const model = body.model.trim();

  // One string or an array of strings, like OpenAI.
  let inputs: string[];
  if (typeof body.input === "string") {
    inputs = [body.input];
  } else if (
    Array.isArray(body.input) &&
    body.input.length > 0 &&
    body.input.every((entry) => typeof entry === "string")
  ) {
    inputs = body.input as string[];
  } else {
    return errorBody(400, "Field 'input' must be a string or a non-empty array of strings.", "invalid_request");
  }

  // Same gate as chat: allowlist, RPM, budget, revoked keys.
  const refused = await guardApiRequest(c, model, { isUtilityEndpoint: true });
  if (refused) return refused;

  const result = await runWorkersAiModeration(c.env, model, inputs);
  if (!result.ok || !result.results) {
    const err = result.error;
    return errorBody(result.status, err?.message ?? "Moderation failed", err?.classification ?? "other_error", {
      retryable: err?.retryable ?? false,
      ...(err?.upstream ? { upstream: err.upstream } : {}),
    });
  }

  // One served request, priced on the input tokens — through the chat usage
  // path (no second writer).
  const promptTokens = inputs.reduce((sum, input) => sum + estimateTokens(input), 0);
  const providerId = model.includes("/") ? model.split("/")[0] : "cloudflare-ai";
  recordRequestUsage(c.env, c.get("principal") as AuthPrincipal | null | undefined, providerId, promptTokens, 0, safeCtx(c));

  return Response.json(
    {
      id: `modr-${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`,
      model,
      results: result.results,
    },
    { status: 200, headers: { "X-EdgeRouter-Model": model } },
  );
}

function safeCtx(c: ModerationCtx): ExecutionContext | undefined {
  try {
    return c.executionCtx as ExecutionContext;
  } catch {
    return undefined;
  }
}
