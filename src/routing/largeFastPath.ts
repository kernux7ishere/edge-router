/**
 * Streaming fast path for large `/v1/chat/completions` bodies.
 *
 * The normal handler parses the JSON body so it can apply compression, web
 * search, response caching, tool emulation, etc. Multi-megabyte payloads cannot
 * afford that on the Workers Free plan (10ms CPU). This module forwards the
 * original body stream with only the top-level `"model"` value rewritten.
 *
 * Eligibility is deliberately narrow:
 *   - one unambiguous provider candidate
 *   - plain OpenAI-compatible request/response surface (or Gemini's OpenAI
 *     compatibility base URL, or Anthropic via Cloudflare AI Gateway `/compat`)
 *   - no body-mutating provider quirks / header hooks
 *
 * Anything else either falls back to the normal parser (small bodies) or is
 * rejected/forwarded to `HEAVY_FALLBACK_URL` (large bodies), never full-parsed
 * inside the Worker.
 */

import { forbidden, type AuthPrincipal } from "@/admin/auth";
import type { AdminConfig } from "@/admin/store";
import { parseCredentialPayload, applyHeaderHooks } from "@/adapters/openai-compatible";
import {
  GEMINI_OPENAI_COMPAT_BASE_URL,
  isOpenAICompatBaseUrl,
  normalizeProviderId,
  resolveGeminiSurface,
} from "@/config/providerAliases";
import { getProviderConfig } from "@/config/providers";
import { proxiedFetch } from "@/config/upstreamProxy";
import { isRequestModelAllowed, resolveCandidates } from "@/routing/cascade";
import { selectCredentialForAttempt } from "@/routing/keyPool";
import { resolveRequestProxy } from "@/routing/proxyResolver";
import { boundedInt, withDeadline } from "@/routing/resilience";
import { checkBudget } from "@/routing/costTracker";
import { enforceRateLimit } from "@/routing/rateLimiter";
import type { ChatCompletionRequest } from "@/types/openai";
import type { EnvBindings } from "@/types/provider";
import type { LargeBody } from "./largeBody";

/** Bodies up to this size may still use the normal parser as a fallback. */
const NORMAL_FALLBACK_LIMIT_BYTES = 512 * 1024;

const HOP_BY_HOP_HEADERS = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
];

const RESPONSE_SKIP_HEADERS = new Set([
  "content-encoding",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
]);

export interface LargeFastPathOptions {
  env: EnvBindings;
  adminCfg: AdminConfig;
  principal?: AuthPrincipal | null;
  ctx?: ExecutionContext;
  body: LargeBody;
  requestHeaders: Headers;
}

function errorResponse(status: number, message: string, code: string): Response {
  return Response.json(
    { error: { message, type: "invalid_request_error", code } },
    { status },
  );
}

function forwardUpstreamResponse(response: Response): Response {
  const headers = new Headers();
  response.headers.forEach((value, key) => {
    if (RESPONSE_SKIP_HEADERS.has(key.toLowerCase())) return;
    headers.set(key, value);
  });
  if (!headers.has("content-type")) headers.set("content-type", "application/json");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function stripProviderPrefix(
  providerId: string,
  model: string,
  provider: ReturnType<typeof getProviderConfig>,
): string {
  const accepted = [providerId, provider?.alias, ...(provider?.aliases || [])].filter(
    (prefix): prefix is string => Boolean(prefix),
  );
  for (const prefix of accepted) {
    if (model.startsWith(`${prefix}/`)) {
      return model.slice(prefix.length + 1) || model;
    }
  }
  return model;
}

function keyStrategyFor(adminCfg: AdminConfig, providerId: string) {
  return adminCfg.providerSettings?.[providerId]?.keyStrategy ?? "priority";
}

async function forwardToHeavyFallback(
  opts: LargeFastPathOptions,
  fallbackUrl: string,
): Promise<Response> {
  const headers = new Headers(opts.requestHeaders);
  for (const header of HOP_BY_HOP_HEADERS) headers.delete(header);

  const timeoutMs = boundedInt(opts.env.CASCADE_TIMEOUT_MS, 45000, 5000, 120000);
  const response = await withDeadline(
    (signal) =>
      proxiedFetch(fallbackUrl, {
        method: "POST",
        headers,
        body: opts.body.makeBody(),
        signal,
      }),
    timeoutMs,
  );
  return forwardUpstreamResponse(response);
}

/**
 * Rejects a large body that cannot use the fast path. Small-ish requests still
 * return null so the caller can use the normal parser; multi-MB payloads are
 * never parsed inside the Worker.
 */
async function rejectLargeBody(
  opts: LargeFastPathOptions,
  message: string,
  code = "large_body_unsupported",
  allowNormalFallback = true,
): Promise<Response | null> {
  const fallbackUrl = (opts.env.HEAVY_FALLBACK_URL || "").trim();
  if (fallbackUrl) return forwardToHeavyFallback(opts, fallbackUrl);

  const size = opts.body.knownLength || opts.body.totalBytes;
  if (allowNormalFallback && size > 0 && size <= NORMAL_FALLBACK_LIMIT_BYTES) return null;

  await opts.body.cancel();
  return errorResponse(413, message, code);
}

async function forwardAnthropicViaAiGateway(opts: LargeFastPathOptions): Promise<Response | null> {
  const { env, adminCfg, body } = opts;
  const compatUrl = (env.CF_AIG_COMPAT_URL || "").trim();
  const gatewayToken = (env.CF_AIG_TOKEN || "").trim();

  if (!compatUrl || !gatewayToken) {
    return rejectLargeBody(
      opts,
      "Large Anthropic requests require Cloudflare AI Gateway compatibility mode. " +
        "Configure CF_AIG_COMPAT_URL and CF_AIG_TOKEN, or set HEAVY_FALLBACK_URL.",
      "large_body_anthropic_gateway_missing",
      false,
    );
  }

  const candidateModel = body.model!;
  const credential = await selectCredentialForAttempt(
    env,
    "anthropic",
    candidateModel,
    new Set<string>(),
    keyStrategyFor(adminCfg, "anthropic"),
  );
  if (!credential) {
    await opts.body.cancel();
    return errorResponse(
      503,
      "No Anthropic key is available for this large request.",
      "no_anthropic_key",
    );
  }

  const provider = getProviderConfig("anthropic");
  const cred = parseCredentialPayload(credential.apiKey);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(provider?.headers || {}),
    Accept: body.stream ? "text/event-stream" : "application/json",
    "cf-aig-authorization": `Bearer ${gatewayToken}`,
    "cf-aig-collect-log-payload": "false",
  };
  if (cred.token) headers.Authorization = `Bearer ${cred.token}`;

  const { relayUrl, upstreamProxyUrl } = resolveRequestProxy(adminCfg, "anthropic", credential);
  const timeoutMs = boundedInt(env.CASCADE_TIMEOUT_MS, 45000, 5000, 120000);
  const response = await withDeadline(
    (signal) =>
      proxiedFetch(
        compatUrl,
        {
          method: "POST",
          headers,
          // Keep the `anthropic/<model>` prefix: AI Gateway expects it.
          body: body.makeBody(),
          signal,
        },
        relayUrl,
        upstreamProxyUrl,
      ),
    timeoutMs,
  );
  return forwardUpstreamResponse(response);
}

/**
 * Attempts to forward a large chat-completions body without parsing it.
 *
 * Returns a `Response` when the request was handled (success or a definitive
 * error) and `null` when the caller should fall back to the normal parser.
 */
export async function tryLargeBodyFastPath(
  opts: LargeFastPathOptions,
): Promise<Response | null> {
  const { env, adminCfg, principal, body } = opts;

  if (!body.model) {
    await body.cancel();
    return errorResponse(
      400,
      'A large /v1/chat/completions body must include a top-level "model" field ' +
        "in its first 64 KB or last 4 KB.",
      "model_not_found",
    );
  }

  if (principal) {
    if (!isRequestModelAllowed(body.model, adminCfg, principal)) return forbidden(body.model);

    const rateLimited = await enforceRateLimit(
      env,
      principal,
      opts.ctx,
      adminCfg.gatewaySettings?.enableQuotaSharing,
    );
    if (rateLimited) return rateLimited;

    if (principal.kind === "virtual") {
      const virtual = adminCfg.virtualKeys?.[principal.id];
      const budgetBlocked = await checkBudget(env, principal, {
        dailyLimitUsd: virtual?.dailyBudgetUsd,
        monthlyLimitUsd: virtual?.monthlyBudgetUsd,
      });
      if (budgetBlocked) return budgetBlocked;
    }
  }

  if (body.hasGatewayFields) {
    return rejectLargeBody(
      opts,
      "This large request contains gateway-only fields that need full-body parsing. " +
        "Remove them or set HEAVY_FALLBACK_URL.",
      "large_body_gateway_fields",
    );
  }

  const { candidates } = resolveCandidates(
    { model: body.model, messages: [] } as ChatCompletionRequest,
    adminCfg,
    principal,
  );

  if (candidates.length === 0) {
    await body.cancel();
    return errorResponse(
      400,
      `Model '${body.model}' is unknown or not available.`,
      "model_not_found",
    );
  }
  if (candidates.length > 1) {
    return rejectLargeBody(
      opts,
      `Model '${body.model}' resolves to multiple providers; large-body streaming ` +
        "requires a single unambiguous provider.",
      "large_body_ambiguous_provider",
    );
  }

  const candidate = candidates[0];
  const providerId = normalizeProviderId(candidate.provider);
  const provider = getProviderConfig(providerId);
  const custom = adminCfg.customProviders?.[providerId];
  const customBaseUrl = adminCfg.providerBaseUrls?.[providerId] || custom?.baseUrl;
  const protocol =
    custom?.protocol ||
    provider?.protocol ||
    (provider?.authType === "anthropic" ? "anthropic" : "openai");

  // --- Path 2: Anthropic through Cloudflare AI Gateway `/compat` ---
  if (providerId === "anthropic") {
    return forwardAnthropicViaAiGateway(opts);
  }

  // --- Path 1: plain OpenAI-compatible passthrough (incl. Gemini compat) ---
  const headerHooks = provider?.headerHooks;
  if (headerHooks?.includes("nousAttribution")) {
    return rejectLargeBody(
      opts,
      `Provider '${providerId}' mutates the request body (nousAttribution); ` +
        "large-body streaming is unavailable.",
    );
  }
  if (provider?.quirks && Object.keys(provider.quirks).length > 0) {
    return rejectLargeBody(
      opts,
      `Provider '${providerId}' rewrites the request body; large-body streaming is unavailable.`,
    );
  }
  if (provider?.forceStream) {
    return rejectLargeBody(
      opts,
      `Provider '${providerId}' forces streaming; large-body streaming is unavailable.`,
    );
  }
  if (provider?.hasOAuth || provider?.authType === "oauth") {
    return rejectLargeBody(
      opts,
      `Provider '${providerId}' requires OAuth token handling; large-body streaming is unavailable.`,
    );
  }
  if (protocol !== "openai" && providerId !== "gemini" && providerId !== "ollama") {
    return rejectLargeBody(
      opts,
      `Provider '${providerId}' uses the '${protocol}' protocol; large-body streaming ` +
        "requires an OpenAI-compatible surface.",
    );
  }

  const credential = await selectCredentialForAttempt(
    env,
    providerId,
    candidate.model,
    new Set<string>(),
    keyStrategyFor(adminCfg, providerId),
  );
  if (!credential) {
    await opts.body.cancel();
    return errorResponse(
      503,
      `No key is available for provider '${providerId}'.`,
      "no_provider_key",
    );
  }

  const cred = parseCredentialPayload(credential.apiKey);
  const token = cred.token;
  const targetModel = stripProviderPrefix(providerId, candidate.model, provider);
  let base = (customBaseUrl || provider?.baseUrl || "").replace(/\/+$/, "");
  let endpoint: string;

  if (providerId === "gemini") {
    const surface = resolveGeminiSurface(base, token);
    if (surface !== "openai") {
      return rejectLargeBody(
        opts,
        "Large Gemini requests require an OpenAI-compatible base URL " +
          "(for example https://generativelanguage.googleapis.com/v1beta/openai).",
      );
    }
    base = isOpenAICompatBaseUrl(base) ? base : GEMINI_OPENAI_COMPAT_BASE_URL;
    endpoint = `${base}/chat/completions`;
  } else if (providerId === "ollama" && !/\/(v1|openai)(\/|$)/i.test(base) && !base.endsWith("/chat/completions")) {
    return rejectLargeBody(
      opts,
      "Large Ollama requests require an OpenAI-compatible base URL such as http://localhost:11434/v1.",
    );
  } else if (!base) {
    return rejectLargeBody(opts, `Provider '${providerId}' has no base URL configured.`);
  } else if (providerId === "azure") {
    endpoint = `${base}/openai/deployments/${targetModel}/chat/completions?api-version=2024-02-15-preview`;
  } else {
    endpoint = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
  }

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(provider?.headers || {}),
    Accept: body.stream ? "text/event-stream" : "application/json",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (providerId === "openrouter") headers["X-Title"] = "EdgeRouter";
  applyHeaderHooks(headerHooks, headers, cred, providerId);
  if (providerId === "azure") {
    headers["api-key"] = token;
    delete headers.Authorization;
  }

  const { relayUrl, upstreamProxyUrl } = resolveRequestProxy(adminCfg, providerId, credential);
  // No manual relay/proxy -> use the dedicated US-egress Worker when bound.
  // This is what avoids Google's "User location is not supported" error from
  // Hong Kong colos without running a VPS egress proxy.
  const geminiEgress =
    providerId === "gemini" && !relayUrl && !upstreamProxyUrl
      ? env.GEMINI_EGRESS
      : undefined;
  const timeoutMs = boundedInt(env.CASCADE_TIMEOUT_MS, 45000, 5000, 120000);
  const response = await withDeadline(
    (signal) => {
      const init: RequestInit = {
        method: "POST",
        headers,
        body: body.makeBody(targetModel),
        signal,
      };
      return geminiEgress
        ? geminiEgress.fetch(endpoint, init)
        : proxiedFetch(endpoint, init, relayUrl, upstreamProxyUrl);
    },
    timeoutMs,
  );

  return forwardUpstreamResponse(response);
}
