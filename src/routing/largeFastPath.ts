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
 *   - a plain OpenAI-compatible surface (incl. Gemini's OpenAI compatibility
 *     base URL and Ollama's OpenAI-compatible endpoint)
 *   - no body-mutating provider quirks / header hooks
 *
 * Anthropic `/v1/messages` bodies (custom Anthropic-compatible providers) are
 * forwarded verbatim to `HEAVY_FALLBACK_URL` when configured. Anything else
 * either falls back to the normal parser (small bodies) or is rejected, never
 * full-parsed inside the Worker.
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
import { isProviderAvailable } from "@/routing/circuitBreaker";
import { resolveRequestProxy } from "@/routing/proxyResolver";
import { boundedInt, withDeadline } from "@/routing/resilience";
import { enforceBudgetAndRateLimit, estimateMaxRequestCost, virtualKeyBudget } from "@/routing/costTracker";
import { withRateLimit } from "@/routing/rateLimiter";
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

    // Budget before rate limit (a 402 must not also burn an RPM). The body
    // size is a token upper bound and the first target's price bounds the
    // cost, so the budget counts this request before it dispatches (P1-C4).
    // A refusal after the limiter (no candidate, gateway fields, no key)
    // hands its RPM back (`withRateLimit`).
    const virtual = principal.kind === "virtual" ? adminCfg.virtualKeys?.[principal.id] : undefined;
    const candidates = resolveCandidates(
      { model: body.model, messages: [] } as ChatCompletionRequest,
      adminCfg,
      principal,
    ).candidates;
    const estimateTokens = Math.ceil((body.knownLength || body.totalBytes) / 4);
    const reserveUsd = candidates[0]
      ? estimateMaxRequestCost(candidates[0].provider, estimateTokens, 0)
      : 0;
    const guarded = await enforceBudgetAndRateLimit(env, principal, virtualKeyBudget(virtual), {
      quotaSharingOverride: adminCfg.gatewaySettings?.enableQuotaSharing,
      reserveUsd,
      dispatch: () =>
        withRateLimit(env, principal, adminCfg.gatewaySettings?.enableQuotaSharing, () =>
          dispatchFastPath(opts),
        ),
    });
    return guarded;
  }

  return dispatchFastPath(opts);
}

/**
 * The fast-path body after admission (budget/rate limit for a principal):
 * gateway fields, provider surface, credential and the verbatim forward.
 */
async function dispatchFastPath(opts: LargeFastPathOptions): Promise<Response | null> {
  const { env, adminCfg, principal, body } = opts;

  // P2-R5: a gateway-only field can sit between the head and tail windows; a
  // buffered body is scanned in full before it is forwarded.
  // The head/tail windows miss a field between them: drain the body and scan
  // it in full before anything is forwarded (P2-R5).
  const hasGatewayFieldsInBody =
    body.hasGatewayFields || body.detectGatewayFieldOnStream() || (await body.scanWholeBodyForGatewayFields());
  if (hasGatewayFieldsInBody) {
    // The body is now fully buffered, so the normal parser (which handles these
    // fields exactly) can take it when it is small enough; otherwise reject.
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

  // --- Anthropic `/v1/messages` bodies can only be forwarded verbatim ---
  if (protocol === "anthropic") {
    const fallbackUrl = (env.HEAVY_FALLBACK_URL || "").trim();
    if (!fallbackUrl) {
      return rejectLargeBody(
        opts,
        "Large Anthropic-compatible requests need HEAVY_FALLBACK_URL; the streaming " +
          "fast path cannot rewrite /v1/messages payloads.",
        "large_body_anthropic_fallback_missing",
        false,
      );
    }
    // Forward the untouched request so the Anthropic body arrives byte-for-byte.
    return forwardToHeavyFallback(opts, fallbackUrl);
  }

  // --- Path 1: plain OpenAI-compatible passthrough (incl. Gemini compat) ---
  const headerHooks = provider?.headerHooks;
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

  const { relayUrl, upstreamProxyUrl } = resolveRequestProxy(adminCfg, providerId, credential);
  const timeoutMs = boundedInt(env.CASCADE_TIMEOUT_MS, 45000, 5000, 120000);
  // P2-R3: a refused/limited key rotates to the next one (and a tripped
  // provider is skipped before any request), like the regular cascade.
  if (!(await isProviderAvailable(env, providerId))) {
    return rejectLargeBody(opts, `Provider '${providerId}' is temporarily unavailable.`);
  }
  const tried = new Set<string>();
  let last: Response | null = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    const current =
      attempt === 0
        ? credential
        : await selectCredentialForAttempt(env, providerId, targetModel, tried, keyStrategyFor(adminCfg, providerId));
    if (!current) break;
    if (attempt > 0) {
      tried.add(credential.apiKey);
      const nextToken = parseCredentialPayload(current.apiKey).token;
      if (nextToken) headers.Authorization = `Bearer ${nextToken}`;
    }
    const response = await withDeadline(
      (signal) =>
        proxiedFetch(
          endpoint,
          { method: "POST", headers, body: body.makeBody(targetModel), signal },
          relayUrl,
          upstreamProxyUrl,
        ),
      timeoutMs,
    );
    if ((response.status === 401 || response.status === 403 || response.status === 429) && !response.bodyUsed) {
      // Key-scoped failure: the next key of this provider may work.
      last = response;
      tried.add(current.apiKey);
      continue;
    }
    return forwardUpstreamResponse(response);
  }
  if (last) return forwardUpstreamResponse(last);
  return rejectLargeBody(opts, `No key is available for provider '${providerId}'.`);
}
