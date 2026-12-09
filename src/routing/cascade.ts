import { enrichModelMetadata, getStaticCatalog, getProviderModelSet } from "@/config/modelRegistry";
import { usableProviderIds } from "@/routing/credentialHealth";
import { coolDown, retryAfterSeconds } from "@/models/routeCache";
import { ownEntries } from "@/adapters/openai-compatible";
import { executeProviderRequest } from "@/adapters/dispatch";
import { markKeyModelUnavailable, markKeyRateLimited, selectCredentialForAttempt } from "./keyPool";
import { resolveRequestProxy } from "./proxyResolver";
import { classifyUpstreamFailure } from "./errorScope";
import { egressSettingFor, getAdminConfigShared, isVirtualKeyRevoked } from "@/admin/store";
import { classifyError, isRetryableClassification } from "@/admin/providerTest";
import { getProviderConfig, isBuiltInProvider, registerCustomProvider, PROVIDER_REGISTRY } from "@/config/providers";
import { normalizeProviderId } from "@/config/providerAliases";
import { applyRoutingStrategy, recordCandidateSuccess, type TargetCandidate } from "./strategies";
import { injectToolCallingPrompt, postProcessEmulatedResponse, completionToSSE } from "@/adapters/toolEmulation";
import { withDeadline, UpstreamTimeout, boundedInt } from "./resilience";
import { recordTtft } from "./latency";
import { enforceRateLimit } from "./rateLimiter";
import { getCachedResponse, cacheResponse, isRequestCacheable } from "./responseCache";
import { recordUsage, checkBudget, meterStreamResponse } from "./costTracker";
import { isProviderAvailable, recordProviderFailure, recordProviderSuccess } from "./circuitBreaker";
import type { ChatCompletionRequest } from "@/types/openai";
import type { EnvBindings } from "@/types/provider";
import type { AdminConfig, AdminConfigView } from "@/admin/store";
import {
  forbidden,
  isModelAllowed,
  isPrincipalRestricted,
  type AuthPrincipal,
} from "@/admin/auth";

function isCandidateAllowed(provider: string, modelName: string, adminCfg?: AdminConfigView): boolean {
  if (!adminCfg) return true;
  if (adminCfg.providerStates?.[provider]?.enabled === false) return false;
  if (adminCfg.modelStates?.[`${provider}/${modelName}`]?.enabled === false) return false;
  if (adminCfg.modelStates?.[modelName]?.enabled === false) return false;
  if (adminCfg.removedModels?.[provider]?.includes(modelName)) return false;
  return true;
}

interface CandidateEntry {
  candidates: TargetCandidate[];
  comboStrategy?: string;
  combo: boolean;
}

/**
 * Per-config candidate memo. `adminCfg` identity is stable between config
 * writes (see getAdminConfigShared), so repeated requests for the same model —
 * and the double resolution done by restricted-model checks — skip the full
 * ~90-provider catalog scan.
 */
const candidateCache = new WeakMap<object, Map<string, CandidateEntry>>();
const registeredCascadeConfigs = new WeakSet<object>();

function computeCandidates(model: string, adminCfg?: AdminConfigView): CandidateEntry {
  // 1. Smart combos
  if (adminCfg?.combos?.[model]?.enabled) {
    const combo = adminCfg.combos[model];
    const validTargets = combo.targets
      .filter((t) => isCandidateAllowed(t.provider, t.model, adminCfg))
      .map((t) => {
        const enriched = enrichModelMetadata(t.provider, t.model);
        return {
          provider: t.provider,
          model: t.model,
          weight: t.weight,
          priority: t.priority,
          cost: enriched.pricing?.input_per_million ?? 0,
        };
      });

    return {
      candidates: validTargets,
      comboStrategy: combo.strategy,
      combo: true,
    };
  }

  // 2. Explicit Cloudflare Workers AI prefix (@cf/...)
  if (model.startsWith("@cf/")) {
    const provider = "cloudflare-ai";
    if (isCandidateAllowed(provider, model, adminCfg)) {
      const enriched = enrichModelMetadata(provider, model);
      return {
        candidates: [
          {
            provider,
            model,
            weight: 1,
            priority: 1,
            cost: enriched.pricing?.input_per_million ?? 0,
          },
        ],
        combo: false,
      };
    }
    return { candidates: [], combo: false };
  }

  // 3. Gateway prefix vs model namespace disambiguation:
  //    "groq/llama-3.3-70b-versatile" -> prefix "groq" is the provider
  //    "openai/gpt-oss-120b"          -> prefix "openai" is the model namespace served by Groq
  if (model.includes("/")) {
    const slashIdx = model.indexOf("/");
    const rawPrefix = model.slice(0, slashIdx);
    const providerId = normalizeProviderId(rawPrefix);

    const isKnownProvider =
      isBuiltInProvider(providerId) ||
      Boolean(adminCfg?.customProviders?.[providerId]) ||
      Boolean(getProviderConfig(providerId));

    if (isKnownProvider) {
      const subModel = model.slice(slashIdx + 1);

      // Memoized built-in catalog Set + tiny custom arrays: avoids rebuilding a
      // fresh spread array and doing two O(n) `includes` scans per resolution.
      //
      // Custom providers are validated exactly like built-ins. Skipping the
      // membership check for them let any sub-model through, so typos burned a
      // cascade attempt (and a retry) per request and ended in 502 instead of
      // 400 model_not_found.
      const registrySet = getProviderModelSet(providerId);
      const extraCustom = [
        ...(adminCfg?.customModels?.[providerId] || []),
        ...(adminCfg?.customProviders?.[providerId]?.models || []),
      ];
      const hasModel = (id: string) => registrySet.has(id) || extraCustom.includes(id);

      const subModelInCatalog = hasModel(subModel) || hasModel(model);

      if (subModelInCatalog) {
        const normalizedModel = providerId === rawPrefix ? model : `${providerId}/${subModel}`;
        if (
          isCandidateAllowed(providerId, model, adminCfg) &&
          isCandidateAllowed(providerId, subModel, adminCfg)
        ) {
          const enriched = enrichModelMetadata(providerId, subModel);
          return {
            candidates: [
              {
                provider: providerId,
                model: normalizedModel,
                weight: 1,
                priority: 1,
                cost: enriched.pricing?.input_per_million ?? 0,
              },
            ],
            combo: false,
          };
        }
        return { candidates: [], combo: false };
      }
    }
  }

  // 4. Search providers that serve this model id.
  //
  // For a bare id the same name can exist on several providers (e.g. a custom
  // provider that proxies "gpt-oss-120b" while `groq` also lists it). Picking the first built-in silently sent the request to the wrong
  // provider. Rank all matches: custom providers first (adding a custom
  // provider with that id is an explicit admin choice), then built-ins in
  // registry order. Namespaced ids (e.g. "openai/gpt-oss-120b") keep the
  // previous first-match behaviour: the namespace is part of the model name.
  const namespaced = model.includes("/");
  const matches: Array<{ provider: string; model: string; cost: number }> = [];

  if (!namespaced && adminCfg?.customProviders) {
    for (const [cpId, cp] of ownEntries(adminCfg.customProviders)) {
      if (!cp || typeof cp !== "object") continue;
      if (!isCandidateAllowed(cpId, model, adminCfg)) continue;
      const allModels = [...(cp.models || []), ...(adminCfg.customModels?.[cpId] || [])];
      if (allModels.includes(model)) {
        matches.push({ provider: cpId, model, cost: cp.costPerMillionInput ?? 0 });
      }
    }
  }

  // Reuse a Set of provider ids that serve built-in catalogs so the per-provider
  // lookup is O(1) instead of rebuilding arrays and scanning with `includes`.
  for (const pId of Object.keys(PROVIDER_REGISTRY)) {
    if (!isBuiltInProvider(pId)) continue;
    if (!isCandidateAllowed(pId, model, adminCfg)) continue;

    const registrySet = getProviderModelSet(pId);
    const customModels = adminCfg?.customModels?.[pId];
    const inCustom = customModels ? customModels.includes(model) : false;
    if (registrySet.has(model) || inCustom) {
      const enriched = enrichModelMetadata(pId, model);
      matches.push({ provider: pId, model, cost: enriched.pricing?.input_per_million ?? 0 });
      if (namespaced) break;
    }
  }

  return {
    candidates: matches.map((match) => ({
      provider: match.provider,
      model: match.model,
      weight: 1,
      priority: 1,
      cost: match.cost,
    })),
    combo: false,
  };
}

export function resolveCandidates(
  request: ChatCompletionRequest,
  adminCfg?: AdminConfig,
  principal?: AuthPrincipal | null
): { candidates: TargetCandidate[]; comboStrategy?: string } {
  const model = (request.model || "").trim();
  if (!model) return { candidates: [] };

  let entry: CandidateEntry;
  if (adminCfg) {
    let byModel = candidateCache.get(adminCfg);
    if (!byModel) {
      byModel = new Map<string, CandidateEntry>();
      candidateCache.set(adminCfg, byModel);
    }
    const cached = byModel.get(model);
    if (cached) {
      entry = cached;
    } else {
      entry = computeCandidates(model, adminCfg);
      // A config can legitimately see many distinct model ids; keep the cache
      // bounded for long-lived isolates.
      if (byModel.size >= 2048) byModel.clear();
      byModel.set(model, entry);
    }
  } else {
    entry = computeCandidates(model, undefined);
  }

  if (!principal || !isPrincipalRestricted(principal)) {
    return { candidates: entry.candidates, comboStrategy: entry.comboStrategy };
  }

  // Restricted virtual keys: the catalog result is principal-independent, so
  // filter the cached list instead of recomputing it.
  if (entry.combo) {
    if (!isModelAllowed(principal, model)) return { candidates: [] };
    return { candidates: entry.candidates, comboStrategy: entry.comboStrategy };
  }
  return {
    candidates: entry.candidates.filter((c) => isModelAllowed(principal, c.model, c.provider)),
  };
}

export function isRequestModelAllowed(
  model: string,
  adminCfg: AdminConfig,
  principal?: AuthPrincipal | null
): boolean {
  if (!principal || !isPrincipalRestricted(principal)) return true;
  const trimmed = (model || "").trim();
  if (!trimmed) return false;
  if (adminCfg.combos?.[trimmed]?.enabled) {
    return isModelAllowed(principal, trimmed);
  }
  const { candidates } = resolveCandidates({ model: trimmed, messages: [] }, adminCfg, principal);
  if (candidates.length > 0) return true;
  const unrestricted = resolveCandidates({ model: trimmed, messages: [] }, adminCfg);
  if (unrestricted.candidates.length > 0) return false;
  return isModelAllowed(principal, trimmed);
}

/**
 * Prices + usage bucket of a provider for `recordUsage` (P1-A7): a custom
 * provider keeps its stored prices and its own bucket, the principal's budget
 * sums every custom bucket below (`checkBudget(..., [ids])`).
 */
function pricedArgs(adminCfg: AdminConfig, providerId: string, modelId?: string): [
  { costPerMillionInput?: number; costPerMillionOutput?: number } | null,
  string | undefined,
  string | undefined,
] {
  const cp = adminCfg.customProviders?.[normalizeProviderId(providerId)];
  // Price a custom provider from its stored rates (when it has any), but record
  // the usage under the CALLER (no bucketKey): the row used to move to
  // `usage:<provider>:…`, so the principal's own usage never saw the request.
  // A provider saved without rates yields 0 here; `modelId` lets `recordUsage`
  // fall back to the model's published price instead of recording $0.
  if (!cp) return [null, undefined, modelId];
  const hasRates = (cp.costPerMillionInput ?? 0) > 0 || (cp.costPerMillionOutput ?? 0) > 0;
  return [
    hasRates
      ? { costPerMillionInput: cp.costPerMillionInput, costPerMillionOutput: cp.costPerMillionOutput }
      : null,
    undefined,
    modelId,
  ];
}

/**
 * Allowlist + RPM + budget for one request (any `/v1` surface).
 *
 * Chat/decide already run the model check inside the cascade; the compiled
 * read path and the media handlers call this so a restricted key cannot use
 * them, and so their calls count toward RPM/budget.
 */
export async function authorizeApiRequest(
  request: { model?: string },
  env: EnvBindings,
  adminCfg: AdminConfig,
  principal?: AuthPrincipal | null,
  ctx?: ExecutionContext,
  skipModelCheck = false,
): Promise<Response | null> {
  if (!principal) return null;
  // A deleted virtual key must stop working at once. The revocation is read
  // from its own small KV entry (see `markVirtualKeyRevoked`), because the key
  // can still be present in a stale copy of `admin:config` for a while.
  if (principal.kind === "virtual" && (await isVirtualKeyRevoked(env, principal.id))) {
    return Response.json(
      {
        error: {
          message: "This API key has been revoked.",
          type: "unauthorized",
          code: "key_revoked",
        },
      },
      { status: 401 },
    );
  }
  // Surfaces with no model to resolve (`/v1/search`, `/v1/web/fetch`, MCP): a
  // restricted key may still use them only when its allowlist covers the
  // surface explicitly, or when the key is not model-restricted at all.
  if (!request.model && principal.kind === "virtual" && isPrincipalRestricted(principal)) {
    return Response.json(
      {
        error: {
          message:
            "This key is restricted to specific models; search and web fetch are not available to it. " +
            "An unrestricted key can use them.",
          type: "forbidden",
          code: "surface_not_allowed",
        },
      },
      { status: 403 },
    );
  }
  if (!skipModelCheck && request.model && !isRequestModelAllowed(request.model, adminCfg, principal)) {
    return forbidden(request.model);
  }
  // `ctx` intentionally not forwarded: waitUntil is not needed for a counter
  // that must be visible to the next request anyway.
  const rlBlocked = await enforceRateLimit(env, principal, undefined, adminCfg.gatewaySettings?.enableQuotaSharing);
  if (rlBlocked) return rlBlocked;
  const budget =
    principal.kind === "virtual"
      ? {
          dailyLimitUsd: adminCfg.virtualKeys?.[principal.id]?.dailyBudgetUsd,
          monthlyLimitUsd: adminCfg.virtualKeys?.[principal.id]?.monthlyBudgetUsd,
        }
      : undefined;
  if (budget) {
    const budgetBlocked = await checkBudget(env, principal, budget, undefined, Object.keys(adminCfg.customProviders || {}));
    if (budgetBlocked) return budgetBlocked;
  }
  return null;
}

/**
 * Records spend for a request that does not go through the cascade.
 *
 * Hand `ctx` (the request's `waitUntil`) or `await` the returned promise: the
 * callers in the compiled read path hand the write to an execution context, and
 * must do it for the same reason the cascade awaits its own write — a pending
 * promise that is not kept alive can be frozen with the isolate, leaving the
 * usage record missing from the read until a later flush.
 */
export function recordRequestUsage(
  env: EnvBindings,
  principal: AuthPrincipal | null | undefined,
  providerId: string,
  promptTokens: number,
  completionTokens: number,
  ctx?: ExecutionContext,
  adminCfg?: AdminConfig,
): Promise<void> {
  if (!principal) return Promise.resolve();
  const usage = recordUsage(
    env,
    principal,
    providerId,
    promptTokens,
    completionTokens,
    ...(adminCfg
      ? pricedArgs(adminCfg, providerId)
      : ([null, undefined, undefined] as [null, undefined, undefined])),
  );
  if (ctx) ctx.waitUntil(usage);
  return usage;
}

function sanitiseError(raw: string, provider: string, status: number): string {
  if (status === 429) return `Provider ${provider} rate-limited (429)`;
  if (status === 401 || status === 403) return `Provider ${provider} auth error (${status})`;
  if (status >= 500) return `Provider ${provider} server error (${status})`;
  // Slice first so the redaction regex only scans the (short) retained prefix
  // instead of an arbitrarily large upstream error body.
  const safe = raw.slice(0, 400).replace(/[A-Za-z0-9_-]{20,}/g, "***").slice(0, 120);
  return `Provider ${provider} error (${status}): ${safe}`;
}

function extractTokenUsage(body: any): { prompt: number; completion: number } {
  const usage = body?.usage || {};
  return {
    prompt: usage.prompt_tokens || usage.input_tokens || 0,
    completion: usage.completion_tokens || usage.output_tokens || 0,
  };
}

/**
 * The provider a cache HIT was served by (for its price). The cache key is a
 * hash of the request, so the provider is not stored: the cached body carries
 * the upstream model id and is mapped back through the same candidates the
 * first (miss) request used. An unknown answer falls back to the request model
 * and costs 0.
 */
function cachedProviderId(request: ChatCompletionRequest, adminCfg: AdminConfig, body: any): string {
  const upstreamModel = typeof body?.model === "string" ? body.model : "";
  const model = request.model || "";
  const candidates = resolveCandidates({ ...request, model }, adminCfg).candidates;
  if (upstreamModel) {
    const hit = candidates.find((c) => c.model === upstreamModel || c.model.endsWith(`/${upstreamModel}`));
    if (hit) return hit.provider;
  }
  return candidates[0]?.provider ?? model;
}

/**
 * Targets taken from a compiled route (`model:route:*`).
 *
 * Set by the read path so chat honours the same ordered fallback, ctx filter
 * and 429 cooldowns as the other endpoints, while this module keeps owning the
 * provider adapters, payload rewrites and streaming.
 */
export interface RouteDispatchPlan {
  /** [providerId, upstreamModelId, kind?] — the per-target kind is optional (R6). */
  targets: Array<[string, string, number?]>;
  name: string;
  kind: number;
  ctx: number;
  /** True when the caller already checked the endpoint bitmask. */
  checkedEndpoint?: boolean;
}

export async function dispatchWithCascade(
  request: ChatCompletionRequest,
  env: EnvBindings,
  ctx?: ExecutionContext,
  principal?: AuthPrincipal,
  preloadedConfig?: AdminConfig,
  rawBody?: string,
  modelAlreadyAuthorized = false,
  route?: RouteDispatchPlan
): Promise<Response> {
  const adminCfg = preloadedConfig ?? (await getAdminConfigShared(env));

  if (adminCfg.customProviders && !registeredCascadeConfigs.has(adminCfg)) {
    for (const [, cp] of ownEntries(adminCfg.customProviders)) {
      if (cp && typeof cp === "object") registerCustomProvider(cp.id, cp as any);
    }
    registeredCascadeConfigs.add(adminCfg);
  }

  if (principal) {
    const refused = await authorizeApiRequest(request, env, adminCfg, principal, ctx, modelAlreadyAuthorized);
    if (refused) return refused;
  }

  const cached = await getCachedResponse(request, rawBody);
  if (cached) {
    // A cache HIT is still a served request by this principal: it must count in
    // usage/budgets, or a repeat chat would leave the count flat (the live
    // "requestCount does not move" symptom for a deterministic request). The
    // cached answer carries its original `usage` (the body is stored whole), so
    // tokens and cost are recorded too; a body without it is one request.
    if (principal) {
      const hitBody = await cached
        .clone()
        .json()
        .catch(() => null);
      const hitUsage = hitBody ? extractTokenUsage(hitBody) : { prompt: 0, completion: 0 };
      const hitProvider = cachedProviderId(request, adminCfg, hitBody);
      await recordUsage(
        env,
        principal,
        hitProvider,
        hitUsage.prompt,
        hitUsage.completion,
        ...pricedArgs(adminCfg, hitProvider),
      ).catch(() => {});
    }
    return cached;
  }

  // A compiled route fixes the provider order (bare name = fallback group).
  // P0-3: the compiled order is principal-independent, so a restricted key
  // re-filters it. Otherwise a request falls through to a provider the key may
  // not use as soon as the allowed one fails or is cooled down.
  const routeTargets = route && route.targets.length > 0 ? route.targets : null;
  // P1-R6: the plan is already endpoint-filtered; its third element carries the
  // target's own kind so the adapter side keeps seeing plain 2-tuples.
  const routeCandidates: TargetCandidate[] | null = routeTargets
    ? routeTargets
        .map(([provider, upstream], index) => ({ provider, model: upstream, priority: index + 1, weight: 1, cost: 0 }))
        .filter((candidate) => !principal || isModelAllowed(principal, `${candidate.provider}/${candidate.model}`, candidate.provider))
    : null;
  if (routeTargets && routeCandidates && routeCandidates.length === 0) {
    return Response.json(
      {
        error: {
          message: `Model '${request.model}' has no provider allowed for this key.`,
          type: "invalid_request_error",
          code: "model_not_allowed",
        },
      },
      { status: 403 },
    );
  }
  const { candidates, comboStrategy } = routeCandidates
    ? { candidates: routeCandidates, comboStrategy: "priority" as string }
    : resolveCandidates(request, adminCfg, principal);
  if (candidates.length === 0) {
    return Response.json(
      {
        error: {
          message: `Model '${request.model}' is unknown or not available. Please specify a valid model or provider prefix (e.g. 'groq/llama-3.3-70b-versatile').`,
          type: "invalid_request_error",
          code: "model_not_found",
        },
      },
      { status: 400 }
    );
  }

  const strategyName =
    request.routing_strategy ||
    comboStrategy ||
    adminCfg.gatewaySettings?.defaultRoutingStrategy ||
    env.DEFAULT_ROUTING_STRATEGY ||
    "priority";
  // Session key for `session-affinity` / `auto-combo`: a client-chosen header
  // groups a conversation, `request.user` is the OpenAI-compatible user id.
  const sessionId =
    (request as { session_id?: string; user?: string }).session_id ||
    (request as { user?: string }).user ||
    undefined;
  // Route targets keep their compiled order (no weight/rr reshuffle) and skip
  // the ctx filter/cooldown logic in `pickTargets` only when the caller did it.
  const ordered = routeCandidates
    ? applyRoutingStrategy(routeCandidates, "priority", sessionId)
    : applyRoutingStrategy(candidates, strategyName, sessionId);

  // Combo (and single) steps whose provider has no usable credential cannot
  // serve anything: drop them up front so a dead first step does not burn an
  // attempt (and its retries) before failing over. Ordering of the remaining
  // steps is untouched. Providers not stored in providerStates but present in
  // the config are checked too.
  const providerIdsToPrune = Array.from(new Set(ordered.map((candidate) => candidate.provider)));
  const pruned = await usableProviderIds(env, adminCfg, providerIdsToPrune);
  const live = ordered.filter((candidate) => pruned.has(candidate.provider));
  if (live.length === 0) {
    // Nothing can serve the request: report it as a request error rather than
    // a cascade of dead providers.
    return Response.json(
      {
        error: {
          message: `Model '${request.model}' has no provider with a usable credential. Enable a connection on one of its providers or add a key.`,
          type: "invalid_request_error",
          code: "no_usable_credential",
          attempts: [] as Array<{ provider: string; model: string; status: number }>,
        },
      },
      { status: 503 }
    );
  }

  const maxRetries = boundedInt(env.MAX_RETRIES, 3, 1, 10);
  const candidateTimeout = boundedInt(env.CASCADE_TIMEOUT_MS, 45000, 5000, 120000);
  const cbGlobalEnabled = adminCfg.gatewaySettings?.enableCircuitBreaker !== false;
  const cbDisabledSet = new Set(adminCfg.gatewaySettings?.disabledCircuitProviders || []);

  const hasTools = !!request.tools?.length;
  const wantedStream = request.stream ?? false;
  const attempts: Array<{ provider: string; model: string; status: number; message: string }> = [];
  // Record the skipped steps once so clients still see what was tried.
  for (const candidate of ordered) {
    if (!pruned.has(candidate.provider)) {
      attempts.push({
        provider: candidate.provider,
        model: candidate.model,
        status: 0,
        message: "Skipped: no usable credential",
      });
    }
  }

  // P1-A3: a combo step (or compiled target) the key's allowlist does not
  // cover is skipped *before* dispatch, exactly like the non-combo filter in
  // resolveCandidates, and reported as forbidden when nothing is left.
  let deniedByAllowlist = 0;
  for (const candidate of live) {
    if (principal && isPrincipalRestricted(principal) &&
        !isModelAllowed(principal, candidate.model, candidate.provider)) {
      deniedByAllowlist += 1;
      attempts.push({ provider: candidate.provider, model: candidate.model, status: 403, message: "Model not allowed for this key" });
      continue;
    }
    const cbEnabled = cbGlobalEnabled && !cbDisabledSet.has(candidate.provider);
    const available = cbEnabled ? await isProviderAvailable(env, candidate.provider) : true;
    if (!available) {
      attempts.push({ provider: candidate.provider, model: candidate.model, status: 0, message: "Circuit open" });
      continue;
    }

    const provCfg = getProviderConfig(candidate.provider);
    const needsToolEmulation = hasTools && provCfg?.supportsTools === false;

    let outbound = request;
    if (needsToolEmulation) {
      outbound = injectToolCallingPrompt(request);
    }

    const triedKeys = new Set<string>();
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      const keyStrategy = adminCfg.providerSettings?.[candidate.provider]?.keyStrategy ?? "priority";
  const credential = await selectCredentialForAttempt(
  env,
  candidate.provider,
  candidate.model,
  triedKeys,
  keyStrategy,
  );
      if (!credential) {
        if (attempt === 0) {
          attempts.push({
            provider: candidate.provider,
            model: candidate.model,
            status: 0,
            message: "All keys in cooldown or blocked for this model",
          });
        }
        break;
      }
      triedKeys.add(credential.apiKey);
      const apiKey = credential.apiKey;

      try {
        const customBaseUrl =
          adminCfg.providerBaseUrls?.[candidate.provider] ||
          adminCfg.customProviders?.[candidate.provider]?.baseUrl;
        const { relayUrl: proxyUrl, upstreamProxyUrl } = resolveRequestProxy(
          adminCfg,
          candidate.provider,
          credential,
          {
            // Antigravity needs one sticky proxy per account, so it may run
            // without a relay (the relay/proxy is resolved below).
            allowNoRelay: candidate.provider === "antigravity",
            stickyKey: candidate.provider === "antigravity" ? credential.apiKey : undefined,
          },
        );

        let response: Response;
        // Zero-overhead latency probe: one clock read before the attempt, used
        // as the TTFT baseline (see routing/latency.ts).
        const startedAt = performance.now();
        try {
          response = await withDeadline(async (signal) => {
            const customProtocol = adminCfg.customProviders?.[candidate.provider]?.protocol;
            // Forward the raw body only for the first crafted attempt on a
            // single-candidate, plain-OpenAI request; otherwise undefined and
            // the adapter re-serializes normally.
            const reuseRaw =
              rawBody && live.length === 1 && attempt === 0 && !needsToolEmulation
                ? rawBody
                : undefined;
            return executeProviderRequest({
              request: outbound,
              env,
              providerId: candidate.provider,
              apiKey,
              modelName: candidate.model,
              customBaseUrl,
              customProtocol,
              proxyUrl,
              upstreamProxyUrl,
              // A manual relay/proxy still wins inside the adapters.
              egressSetting: egressSettingFor(adminCfg, candidate.provider),
              rawBody: reuseRaw,
              signal,
            });
          }, candidateTimeout);
        } catch (err) {
          if (err instanceof UpstreamTimeout) {
            attempts.push({ provider: candidate.provider, model: candidate.model, status: 504, message: "Timeout" });
            if (cbEnabled) await recordProviderFailure(env, candidate.provider, ctx);
            break;
          }
          throw err;
        }

        if (response.ok) {
          if (cbEnabled) await recordProviderSuccess(env, candidate.provider, ctx);
          recordCandidateSuccess(candidate, sessionId);

          // Latency signal for the next request: time to first token. For a
          // stream that is when the headers / first chunk arrive (no buffering);
          // for a JSON answer the whole body is the first token. One Map update.
          const recordLatency = () => recordTtft(candidate.provider, performance.now() - startedAt);

          if (needsToolEmulation) {
            try {
              const json = await response.json();
              const processed = postProcessEmulatedResponse(json, request);

              if (principal) {
                const usage = extractTokenUsage(processed);
                await recordUsage(env, principal, candidate.provider, usage.prompt, usage.completion, ...pricedArgs(adminCfg, candidate.provider, candidate.model));
              }

              recordLatency();
              if (wantedStream) return completionToSSE(processed);
              const respBody = new Response(JSON.stringify(processed), {
                headers: { "Content-Type": "application/json" },
              });
              if (ctx && isRequestCacheable(request)) {
                ctx.waitUntil(cacheResponse(request, respBody.clone(), env, rawBody));
              }
              return respBody;
            } catch {
              return Response.json(
                { error: { message: "Upstream returned invalid response", type: "upstream_error" } },
                { status: 502 }
              );
            }
          }

          // Reading usage requires buffering the whole body. Never do that for
          // a streamed response (the clone would tee and buffer the entire SSE
          // stream in memory, burning CPU after the client is already served).
          const responseIsStream = (response.headers.get("content-type") || "").includes("text/event-stream");
          // Streams: headers/first chunk are the TTFT. JSON answers: reading the
          // body here is required for usage/caching anyway, so the full read is
          // the first token.
          if (responseIsStream) recordLatency();
          // Usage must be recorded for every served answer, with or without
          // an `executionCtx` (a runtime without one used to skip the write
          // entirely — a virtual key's usage stayed null forever).
          if (principal && !wantedStream && !responseIsStream) {
            const cloned = response.clone();
            const record = (async () => {
              try {
                const body = await cloned.json();
                const usage = extractTokenUsage(body);
                await recordUsage(env, principal!, candidate.provider, usage.prompt, usage.completion, ...pricedArgs(adminCfg, candidate.provider, candidate.model));
              } catch {
                // A body that cannot be read is still one served request.
                await recordUsage(env, principal!, candidate.provider, 0, 0, ...pricedArgs(adminCfg, candidate.provider)).catch(() => {});
              }
            })();
            // Awaited, not deferred: usage must be on disk before the response
            // returns, otherwise a read from another colo can still see the
            // previous count (the live "not recorded in-window" symptom).
            await record;
          }
          if (ctx && !wantedStream && !responseIsStream && isRequestCacheable(request)) {
            ctx.waitUntil(cacheResponse(request, response.clone(), env, rawBody));
          }

          // Surface what was skipped so the client can explain a slow answer
          // caused by dead combo steps.
          if (!responseIsStream) recordLatency();

          // P1-C1: a streamed answer is reported when the stream ends —
          // tokens from its SSE `usage`, otherwise one request with unknown
          // tokens — so budgets/usage see stream traffic (the default).
          if (responseIsStream) {
            return meterStreamResponse(env, principal, candidate.provider, response, ctx, ...pricedArgs(adminCfg, candidate.provider, candidate.model));
          }
          const skipped = attempts.filter((a) => a.message === "Skipped: no usable credential");
          if (skipped.length > 0) {
            const headers = new Headers(response.headers);
            headers.set(
              "x-edgerouter-skipped-providers",
              Array.from(new Set(skipped.map((a) => a.provider))).join(","),
            );
            return new Response(response.body, {
              status: response.status,
              statusText: response.statusText,
              headers,
            });
          }

          return response;
        }

        const errBody = await response.text().catch(() => "");
        const sanitised = sanitiseError(errBody, candidate.provider, response.status);
        const failure = classifyUpstreamFailure(response.status, errBody);
        attempts.push({
          provider: candidate.provider,
          model: candidate.model,
          status: response.status,
          message: `${sanitised} [${failure.reason}]`,
        });

        if (failure.scope === "key" && apiKey) {
          const p = markKeyRateLimited(env, apiKey, failure.cooldownSec ?? 60);
          if (ctx) ctx.waitUntil(p);
          else await p;
          continue;
        }
        if ((failure.scope === "quota" || failure.scope === "model") && apiKey) {
          // Route targets get the same 429 cooldown the other endpoints use, so
          // the next chat request skips this provider from the very start.
          if (response.status === 429) {
            coolDown(candidate.provider, candidate.model, retryAfterSeconds(response.headers));
          }
          const p = markKeyModelUnavailable(env, apiKey, candidate.model, failure.cooldownSec ?? 3600);
          if (ctx) ctx.waitUntil(p);
          else await p;
          // A 404 means the model does not exist upstream: another key cannot
          // make it appear, so do not retry this candidate.
          if (response.status === 404) break;
          continue;
        }
        if (failure.scope === "transient") {
          if (cbEnabled) await recordProviderFailure(env, candidate.provider, ctx);
        }
        // A provider's server-side error stays the sanitised 502 (the upstream
        // body is not client-readable); only a client-scoped answer (4xx that
        // is not a key/model switch) keeps its real status and body (P2-R4).
        if (live.length === 1 && !(response.status >= 500 || response.status === 429 || response.status === 408)) {
          // Nothing left to fail over to: return the upstream answer with its
          // real status/body (P2-R4: an HTML error page or a plain-text one
          // used to be masked as "All providers failed" / 502).
          return new Response(errBody, {
            status: response.status,
            headers: { "Content-Type": response.headers.get("content-type") || "text/plain; charset=utf-8" },
          });
        }
        break;
      } catch (err: any) {
        const msg = (err?.message || "Unknown error").slice(0, 100);
        attempts.push({ provider: candidate.provider, model: candidate.model, status: 0, message: msg });
        if (cbEnabled) await recordProviderFailure(env, candidate.provider, ctx);
        break;
      }
    }
  }

  if (deniedByAllowlist > 0 && deniedByAllowlist === live.length) {
    return Response.json(
      {
        error: {
          message: `Model '${request.model}' has no provider allowed for this key.`,
          type: "invalid_request_error",
          code: "model_not_allowed",
        },
      },
      { status: 403 },
    );
  }
  console.warn("Cascade exhausted:", JSON.stringify(attempts));
  // Same taxonomy as the model test (`classifyError`): the client sees one
  // classification for the upstream failure, whatever surface it came from.
  // `type` stays for backward compatibility.
  const last = attempts[attempts.length - 1];
  const classification = classifyError(last?.status ?? 502, last?.message ?? "");
  const upstream = attempts
    .map((a) => `${a.provider}/${a.model}: ${a.status} ${a.message}`)
    .join("\n")
    .slice(0, 2000);
  return Response.json(
    {
      error: {
        message: "All providers failed. Please try again later.",
        type: "cascade_exhausted",
        classification,
        retryable: isRetryableClassification(classification),
        upstream,
        attempts: attempts.map((a) => ({ provider: a.provider, model: a.model, status: a.status })),
      },
    },
    { status: 502 }
  );
}
