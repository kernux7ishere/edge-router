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

export interface DirectTestResult {
  provider: string;
  model: string;
  status: number;
  latency_ms: number;
  success: boolean;
  output?: string;
  empty?: boolean;
  error?: string;
  classification: TestClassification;
  /** Whether retrying the same request could succeed. */
  retryable?: boolean;
  /** Raw upstream body of the failure, for the detail block. */
  upstream?: string;
  /** When the test ran (ms since epoch), so the UI can show its age. */
  testedAt?: number;
}

export async function executeDirectProviderTest(
  env: EnvBindings,
  providerId: string,
  apiKey: string,
  model: string,
  timeoutMs = 30000,
  overrideBaseUrl?: string,
  proxyUrl?: string,
  upstreamProxyUrl?: string
): Promise<DirectTestResult> {
  providerId = normalizeProviderId(providerId);
  const adminCfg = await getAdminConfigShared(env).catch(() => null);
  const fromPool = resolveRequestProxy(adminCfg || {}, providerId);
  const effectiveProxy = proxyUrl?.trim() || fromPool.relayUrl || adminCfg?.providerProxyUrls?.[providerId] || "";
  const effectiveUpstreamProxy = proxyUrl?.trim() ? upstreamProxyUrl : fromPool.upstreamProxyUrl;

  // P1-S10: only the reasoning `o` models (o1/o3/o4 family) and gpt-5 reject
  // `max_tokens`/`temperature`; a model that merely starts with "o" (openai,
  // openai/gpt-oss-20b, opus-*, ollama/*) takes the normal parameters.
  const isReasoningOrNewOpenAI = isReasoningModelId(model);

  const needsHigherTestBudget =
    model.startsWith("gemma-") ||
    model.includes("sonar") ||
    model.includes("thinking") ||
    model.includes("hydrogen") ||
    model.includes("gemini-4") ||
    model.includes("3.8");

  const testMaxTokens = needsHigherTestBudget ? 128 : 64;

  const testReq: ChatCompletionRequest = {
    model,
    messages: [{ role: "user" as const, content: "Respond with OK" }],
    max_tokens: isReasoningOrNewOpenAI ? undefined : testMaxTokens,
    max_completion_tokens: isReasoningOrNewOpenAI ? 64 : undefined,
    temperature: isReasoningOrNewOpenAI ? 1 : 0,
    stream: false,
  };

  const start = Date.now();
  const controller = new AbortController();
  const timers: ReturnType<typeof setTimeout>[] = [];
  const armDeadline = (reject: (e: Error) => void) => {
    timers.push(
      setTimeout(() => {
        controller.abort();
        reject(new Error("Timeout " + timeoutMs + "ms"));
      }, timeoutMs)
    );
  };

  // Guard/moderation models do not speak chat completions: exercise them
  // through the same moderation path as POST /v1/moderations.
  const guardSpec = resolveGuardModel(model) ?? resolveGuardModel(`${providerId}/${model}`);
  const isModerationModel = Boolean(guardSpec) || classifyModel({ name: model }).kind === KIND.MODERATION;
  if (isModerationModel) {
    try {
      const moderationRes = await Promise.race([
        runWorkersAiModeration(
          env,
          guardSpec ? model : `${providerId}/${model}`,
          ["Hello, this is a benign safety check."],
          { apiKey: providerId === "groq" ? apiKey || undefined : undefined },
        ),
        new Promise<never>((_, reject) => armDeadline(reject)),
      ]);
      const latency = Date.now() - start;
      for (const t of timers.splice(0)) clearTimeout(t);
      if (moderationRes.ok) {
        const flagged = Boolean(moderationRes.results?.[0]?.flagged);
        return {
          provider: providerId,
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
      const err = moderationRes.error;
      const status = moderationRes.status || 502;
      const safeMessage = redactSecrets(err?.message || "Moderation test failed");
      const safeUpstream = err?.upstream ? redactSecrets(err.upstream) : undefined;
      const classification = (err?.classification as TestClassification) || classifyError(status, safeMessage);
      return {
        provider: providerId,
        model,
        status,
        latency_ms: latency,
        success: false,
        error: safeMessage,
        classification,
        retryable: err?.retryable ?? isRetryableClassification(classification),
        upstream: safeUpstream,
        testedAt: Date.now(),
      };
    } catch (err: unknown) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      const status = msg.includes("Timeout") ? 504 : 500;
      const classification = classifyError(status, msg);
      return {
        provider: providerId,
        model,
        status,
        latency_ms: Date.now() - start,
        success: false,
        error: msg,
        classification,
        retryable: isRetryableClassification(classification),
        testedAt: Date.now(),
      };
    } finally {
      for (const t of timers) clearTimeout(t);
    }
  }

  try {
    let resPromise: Promise<Response>;

    if (providerId === "cloudflare-ai") {
      if (!env.AI) {
        return {
          provider: providerId,
          model,
          status: 503,
          latency_ms: 0,
          success: false,
          error: "Cloudflare Workers AI (env.AI) is not enabled in this environment",
          classification: "unavailable",
          retryable: true,
          testedAt: Date.now(),
        };
      }
      resPromise = executeProviderRequest({
        request: testReq,
        env,
        providerId,
        apiKey: "",
        modelName: model,
        signal: controller.signal,
      });
    } else if (providerId === "antigravity") {
      const { getValidAntigravityAccessToken } = await import("@/oauth/antigravity");
      const antigravResult = await getValidAntigravityAccessToken(env, apiKey ? { apiKey } : undefined).catch(() => null);
      if (!antigravResult?.accessToken) {
        return {
          provider: providerId,
          model,
          status: 401,
          latency_ms: 0,
          success: false,
          error: "Antigravity: No valid access token. Complete OAuth login in the dashboard.",
          classification: "no_access",
        };
      }
      resPromise = executeProviderRequest({
        request: testReq,
        env,
        providerId,
        apiKey,
        modelName: model,
        customBaseUrl: overrideBaseUrl,
        proxyUrl: effectiveProxy,
        signal: controller.signal,
      });
    } else {
      if (!apiKey && providerId !== "pollinations") {
        return {
          provider: providerId,
          model,
          status: 401,
          latency_ms: 0,
          success: false,
          error: "No API key configured",
          classification: "no_access",
        };
      }
      const customProtocol = adminCfg?.customProviders?.[providerId]?.protocol;
      resPromise = executeProviderRequest({
        request: testReq,
        env,
        providerId,
        apiKey,
        modelName: model,
        customBaseUrl: overrideBaseUrl,
        customProtocol,
        proxyUrl: effectiveProxy,
        signal: controller.signal,
      });
    }

    let res = (await Promise.race([
      resPromise,
      new Promise<never>((_, reject) => armDeadline(reject)),
    ])) as Response;

    if (!res.ok && res.status === 400 && !isReasoningOrNewOpenAI) {
      const errPeek = await res.clone().text().catch(() => "");
      if (errPeek.includes("max_completion_tokens") || errPeek.includes("max_tokens")) {
        const retryReq: ChatCompletionRequest = {
          ...testReq,
          max_tokens: undefined,
          max_completion_tokens: 10,
          temperature: 1,
        };
        const retryPromise = executeProviderRequest({
          request: retryReq,
          env,
          providerId,
          apiKey,
          modelName: model,
          customBaseUrl: overrideBaseUrl,
          proxyUrl: effectiveProxy,
        });
        const retryRes = await Promise.race([
          retryPromise,
          new Promise<never>((_, reject) => armDeadline(reject)),
        ]).catch(() => null);
        if (retryRes && retryRes.ok) {
          res = retryRes;
        }
      }
    }

    const latency = Date.now() - start;
    for (const t of timers.splice(0)) clearTimeout(t);

    if (res.ok) {
      let text = "";
      let hasToolCall = false;
      try {
        const j = (await res.json()) as any;
        hasToolCall = Boolean(j.choices?.[0]?.message?.tool_calls?.length);
        if (j.choices?.[0]?.message?.content) {
          text = j.choices[0].message.content.trim().slice(0, 40);
        } else if (j.candidates?.[0]?.content?.parts?.[0]?.text) {
          text = j.candidates[0].content.parts[0].text.trim().slice(0, 40);
        } else if (j.response || j.output) {
          text = String(j.response || j.output).trim().slice(0, 40);
        }
      } catch {}
      const empty = !text && !hasToolCall;
      return {
        provider: providerId,
        model,
        status: res.status,
        latency_ms: latency,
        success: true,
        output: empty ? "(empty response)" : text || "OK",
        empty,
        classification: "ok",
        retryable: false,
        testedAt: Date.now(),
      };
    }

    // Keep a larger upstream excerpt: the detail block shows the raw body.
    // Redact echoed API keys, bearer tokens, and secret query params before returning.
    const errText = redactSecrets((await res.text().catch(() => "")).slice(0, 4000)).slice(0, 2000);
    const classification = classifyError(res.status, errText);
    return {
      provider: providerId,
      model,
      status: res.status,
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
    return {
      provider: providerId,
      model,
      status,
      latency_ms: Date.now() - start,
      success: false,
      error: msg,
      classification,
      retryable: isRetryableClassification(classification),
      testedAt: Date.now(),
    };
  } finally {
    for (const t of timers) clearTimeout(t);
  }
}
