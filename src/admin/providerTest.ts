import { getAdminConfig } from "./store";
import { resolveRequestProxy } from "@/routing/proxyResolver";
import { executeProviderRequest } from "@/adapters/dispatch";
import { normalizeProviderId } from "@/config/providerAliases";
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
  | "other_error";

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
}

export function classifyError(status: number, errText?: string): TestClassification {
  if (status >= 200 && status < 300) return "ok";
  const err = (errText || "").toLowerCase();
  if (status === 408 || status === 504 || err.includes("timeout") || err.includes("abort")) return "timeout";
  // The provider knows the model but refuses it for this account/plan
  // (e.g. GitHub Copilot Student: "The requested model is not supported").
  // Distinct from model_not_found so the badge reads "model not supported"
  // instead of looking like a broken provider.
  if (
    status === 400 &&
    (err.includes("requested model is not supported") ||
      err.includes("model is not supported") ||
      err.includes("not accessible via the /chat/completions endpoint") ||
      err.includes("not supported for your plan") ||
      err.includes("not supported with your subscription"))
  ) {
    return "model_not_supported";
  }
  if (status === 404 || err.includes("not found") || err.includes("does not exist") || err.includes("invalid model")) {
    return "model_not_found";
  }
  if (status === 401 || status === 403 || err.includes("unauthorized") || err.includes("invalid api key") || err.includes("auth")) {
    return "no_access";
  }
  if (status === 429 || err.includes("quota") || err.includes("rate limit") || err.includes("queue full") || err.includes("exhausted")) {
    return "quota_exceeded";
  }
  if (status === 402 || err.includes("billing") || err.includes("balance") || err.includes("credit") || err.includes("payment")) {
    return "payment_required";
  }
  return "other_error";
}

/** True for ids that need `max_completion_tokens` (o1/o3/o4…, gpt-5…). */
export function isReasoningModelId(model: string): boolean {
  const id = (model || "").toLowerCase().trim();
  const bare = id.slice(id.indexOf("/") + 1);
  return /(?:^|[\/])o\d/.test(id) || /(?:^|[\/])o\d/.test(bare) || bare.includes("gpt-5");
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
  const adminCfg = await getAdminConfig(env).catch(() => null);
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
          classification: "other_error",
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
      };
    }

    const errText = (await res.text().catch(() => "")).slice(0, 240);
    const classification = classifyError(res.status, errText);
    return {
      provider: providerId,
      model,
      status: res.status,
      latency_ms: latency,
      success: false,
      error: errText,
      classification,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const classification = msg.includes("Timeout") ? "timeout" : "other_error";
    return {
      provider: providerId,
      model,
      status: msg.includes("Timeout") ? 504 : 500,
      latency_ms: Date.now() - start,
      success: false,
      error: msg,
      classification,
    };
  } finally {
    for (const t of timers) clearTimeout(t);
  }
}
