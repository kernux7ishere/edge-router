import { getAdminConfigShared } from "./store";
import { resolveRequestProxy } from "@/routing/proxyResolver";
import { executeProviderRequest } from "@/adapters/dispatch";
import { resolveGuardModel, runWorkersAiModeration } from "@/adapters/moderation";
import { classifyModel } from "@/models/classify";
import { KIND } from "@/models/types";
import { normalizeProviderId } from "@/config/providerAliases";
import { redactSecrets } from "@/config/urlSafety";
import type { ChatCompletionRequest } from "@/types/openai";
import type { EnvBindings } from "@/types/provider";

export type TestClassification =
  | "ok"
  | "model_not_supported"
  | "model_not_found"
  | "no_access"
  | "quota_exceeded"
  | "payment_required"
  | "timeout"
  | "unavailable"
  | "invalid_request"
  | "other_error";

/**
 * Whether the caller can usefully retry the SAME request. Transient upstream
 * conditions (timeout, rate limit, outage) are retryable; anything the caller
 * or the model choice caused (bad input, wrong model, no permission, no
 * money) is not — retrying it would just fail again.
 */
const RETRYABLE: Record<TestClassification, boolean> = {
  ok: false,
  timeout: true,
  unavailable: true,
  quota_exceeded: true,
  model_not_supported: false,
  model_not_found: false,
  no_access: false,
  payment_required: false,
  invalid_request: false,
  other_error: false,
};

export function isRetryableClassification(classification: TestClassification): boolean {
  return RETRYABLE[classification];
}

/**
 * THE error taxonomy. Every surface (model test, live chat, decisions,
 * embeddings, images, resync, probe) classifies through this one function so
 * the same upstream answer always reads the same code.
 *
 * Order matters: the most specific meaning wins. A 400 that names the model
 * (e.g. "models/genie-4 is only available through the Interactions API") is a
 * model-support problem, not a generic bad request.
 */
export function classifyError(status: number, errText?: string): TestClassification {
  if (status >= 200 && status < 300) return "ok";
  const err = (errText || "").toLowerCase();

  // Transient upstream conditions first: they outrank everything.
  if (
    status === 408 ||
    status === 504 ||
    err.includes("timeout") ||
    err.includes("timed out") ||
    err.includes("deadline exceeded") ||
    err.includes("abort")
  ) {
    return "timeout";
  }
  if (
    status === 503 ||
    status === 502 ||
    err.includes("overloaded") ||
    err.includes("service unavailable") ||
    err.includes("temporarily unavailable") ||
    err.includes("try again later")
  ) {
    return "unavailable";
  }

  // The provider knows the model but refuses it for this account, plan or API
  // surface (Gemini "only available through the Interactions API", GitHub
  // Copilot "requested model is not supported", …).
  if (
    err.includes("requested model is not supported") ||
    err.includes("model is not supported") ||
    err.includes("not supported for this endpoint") ||
    err.includes("not accessible via") ||
    err.includes("not available with this api") ||
    err.includes("only available through") ||
    err.includes("not available through") ||
    /requires the .* api/.test(err) ||
    err.includes("not supported for your plan") ||
    err.includes("not supported with your subscription")
  ) {
    return "model_not_supported";
  }

  if (
    status === 404 ||
    err.includes("not found") ||
    err.includes("does not exist") ||
    err.includes("invalid model") ||
    err.includes("unknown model")
  ) {
    return "model_not_found";
  }

  if (
    status === 401 ||
    status === 403 ||
    err.includes("unauthorized") ||
    err.includes("invalid api key") ||
    err.includes("permission denied") ||
    err.includes("not authorized") ||
    err.includes("access denied")
  ) {
    return "no_access";
  }

  if (err.includes("context length") || err.includes("maximum context") || err.includes("too many tokens")) {
    return "invalid_request";
  }

  if (
    status === 429 ||
    err.includes("quota") ||
    err.includes("rate limit") ||
    err.includes("rate-limit") ||
    err.includes("queue full") ||
    err.includes("exhausted")
  ) {
    return "quota_exceeded";
  }

  if (
    status === 402 ||
    err.includes("billing") ||
    err.includes("balance") ||
    err.includes("credit") ||
    err.includes("payment") ||
    err.includes("insufficient funds")
  ) {
    return "payment_required";
  }

  // Caller-fault 400s: malformed payload, bad parameters, blocked content.
  if (status === 400 || status === 413 || status === 422) {
    return "invalid_request";
  }

  return "other_error";
}

/**
 * The uniform error shape every surface carries (brief: one taxonomy).
 * `upstream` is the raw upstream body (or a safe excerpt) when one exists.
 */
export interface ErrorDetailShape {
  status: number;
  classification: TestClassification;
  message: string;
  retryable: boolean;
  upstream?: string;
}

export function describeError(status: number, message: string, upstream?: string): ErrorDetailShape {
  const classification = classifyError(status, `${message} ${upstream ?? ""}`);
  return {
    status,
    classification,
    message,
    retryable: isRetryableClassification(classification),
    ...(upstream ? { upstream } : {}),
  };
}

/** True for ids that need `max_completion_tokens` (o1/o3/o4…, gpt-5…). */
export function isReasoningModelId(model: string): boolean {
  const id = (model || "").toLowerCase().trim();
  const bare = id.slice(id.indexOf("/") + 1);
  return /(?:^|[\/])o\d/.test(id) || /(?:^|[\/])o\d/.test(bare) || bare.includes("gpt-5");
}

export type DirectTestResult = {
  provider: string;
  model: string;
  status: number;
  latency_ms: number;
  success: boolean;
  output?: string;
  empty?: boolean;
  error?: string;
  classification: TestClassification;
  retryable?: boolean;
  upstream?: string;
  testedAt?: number;
};

const EXTENDED_PROBE_BUDGET_RE = /^(?:gemma-)|sonar|thinking|hydrogen|gemini-4|3\.8/i;

function probeFailure(
  provider: string,
  model: string,
  status: number,
  error: string,
  classification: TestClassification,
  extra?: Partial<DirectTestResult>,
): DirectTestResult {
  return {
    provider,
    model,
    status,
    latency_ms: 0,
    success: false,
    error,
    classification,
    ...extra,
  };
}

function extractProbeOutput(body: any): { text: string; hasToolCall: boolean } {
  const msg = body?.choices?.[0]?.message;
  const hasToolCall = Boolean(msg?.tool_calls?.length);
  const raw =
    (typeof msg?.content === "string" && msg.content) ||
    body?.candidates?.[0]?.content?.parts?.[0]?.text ||
    body?.response ||
    body?.output ||
    "";
  return { text: String(raw).trim().slice(0, 40), hasToolCall };
}

export async function executeDirectProviderTest(
  env: EnvBindings,
  providerId: string,
  apiKey: string,
  model: string,
  timeoutMs = 30000,
  overrideBaseUrl?: string,
  proxyUrl?: string,
  upstreamProxyUrl?: string,
): Promise<DirectTestResult> {
  const canonicalId = normalizeProviderId(providerId);
  const adminCfg = await getAdminConfigShared(env).catch(() => null);
  const poolRoute = resolveRequestProxy(adminCfg || {}, canonicalId);
  const resolvedRelay = proxyUrl?.trim() || poolRoute.relayUrl || adminCfg?.providerProxyUrls?.[canonicalId] || "";
  const resolvedUpstreamProxy = proxyUrl?.trim() ? upstreamProxyUrl : poolRoute.upstreamProxyUrl;

  const useCompletionTokensParam = isReasoningModelId(model);
  const tokenBudget = EXTENDED_PROBE_BUDGET_RE.test(model) ? 128 : 64;

  const probePayload: ChatCompletionRequest = {
    model,
    messages: [{ role: "user", content: "Respond with OK" }],
    max_tokens: useCompletionTokensParam ? undefined : tokenBudget,
    max_completion_tokens: useCompletionTokensParam ? 64 : undefined,
    temperature: useCompletionTokensParam ? 1 : 0,
    stream: false,
  };

  const startedAt = Date.now();
  const ac = new AbortController();
  const activeTimers: ReturnType<typeof setTimeout>[] = [];
  const clearAllTimers = () => {
    for (const id of activeTimers.splice(0)) clearTimeout(id);
  };
  const createDeadline = () =>
    new Promise<never>((_, reject) => {
      activeTimers.push(
        setTimeout(() => {
          ac.abort();
          reject(new Error(`Timeout ${timeoutMs}ms`));
        }, timeoutMs),
      );
    });

  // Exercise guard/moderation models through the dedicated moderation path.
  const guardSpec = resolveGuardModel(model) ?? resolveGuardModel(`${canonicalId}/${model}`);
  if (guardSpec || classifyModel({ name: model }).kind === KIND.MODERATION) {
    try {
      const modOutcome = await Promise.race([
        runWorkersAiModeration(
          env,
          guardSpec ? model : `${canonicalId}/${model}`,
          ["Hello, this is a benign safety check."],
          { apiKey: canonicalId === "groq" ? apiKey || undefined : undefined },
        ),
        createDeadline(),
      ]);
      const latency = Date.now() - startedAt;
      clearAllTimers();

      if (modOutcome.ok) {
        const flagged = Boolean(modOutcome.results?.[0]?.flagged);
        return {
          provider: canonicalId,
          model,
          status: 200,
          latency_ms: latency,
          success: true,
          output: flagged ? "moderation: flagged" : "moderation: safe",
          empty: false,
          classification: "ok",
          retryable: false,
          testedAt: Date.now(),
        };
      }

      const err = modOutcome.error;
      const status = modOutcome.status || 502;
      const safeMsg = redactSecrets(err?.message || "Moderation test failed");
      const classification = (err?.classification as TestClassification) || classifyError(status, safeMsg);
      return probeFailure(canonicalId, model, status, safeMsg, classification, {
        latency_ms: latency,
        retryable: err?.retryable ?? isRetryableClassification(classification),
        upstream: err?.upstream ? redactSecrets(err.upstream) : undefined,
        testedAt: Date.now(),
      });
    } catch (err: unknown) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      const status = msg.includes("Timeout") ? 504 : 500;
      const classification = classifyError(status, msg);
      return probeFailure(canonicalId, model, status, msg, classification, {
        latency_ms: Date.now() - startedAt,
        retryable: isRetryableClassification(classification),
        testedAt: Date.now(),
      });
    } finally {
      clearAllTimers();
    }
  }

  try {
    let upstreamPromise: Promise<Response>;

    if (canonicalId === "cloudflare-ai") {
      if (!env.AI) {
        return probeFailure(
          canonicalId,
          model,
          503,
          "Cloudflare Workers AI (env.AI) is not enabled in this environment",
          "unavailable",
          { retryable: true, testedAt: Date.now() },
        );
      }
      upstreamPromise = executeProviderRequest({
        request: probePayload,
        env,
        providerId: canonicalId,
        apiKey: "",
        modelName: model,
        signal: ac.signal,
      });
    } else if (canonicalId === "antigravity") {
      const { getValidAntigravityAccessToken } = await import("@/oauth/antigravity");
      const tokenInfo = await getValidAntigravityAccessToken(env, apiKey ? { apiKey } : undefined).catch(() => null);
      if (!tokenInfo?.accessToken) {
        return probeFailure(
          canonicalId,
          model,
          401,
          "Antigravity: No valid access token. Complete OAuth login in the dashboard.",
          "no_access",
        );
      }
      upstreamPromise = executeProviderRequest({
        request: probePayload,
        env,
        providerId: canonicalId,
        apiKey,
        modelName: model,
        customBaseUrl: overrideBaseUrl,
        proxyUrl: resolvedRelay,
        upstreamProxyUrl: resolvedUpstreamProxy,
        signal: ac.signal,
      });
    } else {
      if (!apiKey && canonicalId !== "pollinations") {
        return probeFailure(canonicalId, model, 401, "No API key configured", "no_access");
      }
      upstreamPromise = executeProviderRequest({
        request: probePayload,
        env,
        providerId: canonicalId,
        apiKey,
        modelName: model,
        customBaseUrl: overrideBaseUrl,
        customProtocol: adminCfg?.customProviders?.[canonicalId]?.protocol,
        proxyUrl: resolvedRelay,
        upstreamProxyUrl: resolvedUpstreamProxy,
        signal: ac.signal,
      });
    }

    let response = await Promise.race([upstreamPromise, createDeadline()]);

    // Retry once with `max_completion_tokens` if an unlisted reasoning model rejects `max_tokens`.
    if (!response.ok && response.status === 400 && !useCompletionTokensParam) {
      const peek = await response.clone().text().catch(() => "");
      if (peek.includes("max_completion_tokens") || peek.includes("max_tokens")) {
        const retryPromise = executeProviderRequest({
          request: {
            ...probePayload,
            max_tokens: undefined,
            max_completion_tokens: 10,
            temperature: 1,
          },
          env,
          providerId: canonicalId,
          apiKey,
          modelName: model,
          customBaseUrl: overrideBaseUrl,
          proxyUrl: resolvedRelay,
          upstreamProxyUrl: resolvedUpstreamProxy,
        });
        const retryResponse = await Promise.race([retryPromise, createDeadline()]).catch(() => null);
        if (retryResponse?.ok) response = retryResponse;
      }
    }

    const latency = Date.now() - startedAt;
    clearAllTimers();

    if (response.ok) {
      let preview = { text: "", hasToolCall: false };
      try {
        preview = extractProbeOutput(await response.json());
      } catch {
        // Non-JSON 200 treated as empty preview
      }
      const empty = !preview.text && !preview.hasToolCall;
      return {
        provider: canonicalId,
        model,
        status: response.status,
        latency_ms: latency,
        success: true,
        output: empty ? "(empty response)" : preview.text || "OK",
        empty,
        classification: "ok",
        retryable: false,
        testedAt: Date.now(),
      };
    }

    const errText = redactSecrets((await response.text().catch(() => "")).slice(0, 4000)).slice(0, 2000);
    const classification = classifyError(response.status, errText);
    return {
      provider: canonicalId,
      model,
      status: response.status,
      latency_ms: latency,
      success: false,
      error: errText.slice(0, 240),
      classification,
      retryable: isRetryableClassification(classification),
      upstream: errText,
      testedAt: Date.now(),
    };
  } catch (err: unknown) {
    const msg = redactSecrets(err instanceof Error ? err.message : String(err));
    const status = msg.includes("Timeout") ? 504 : 500;
    const classification = classifyError(status, msg);
    return probeFailure(canonicalId, model, status, msg, classification, {
      latency_ms: Date.now() - startedAt,
      retryable: isRetryableClassification(classification),
      testedAt: Date.now(),
    });
  } finally {
    clearAllTimers();
  }
}
