import { enrichModelMetadata, getStaticCatalog } from "@/config/modelRegistry";
import { executeAntigravityRequest } from "@/adapters/antigravity";
import { executeCloudflareAI } from "@/adapters/cloudflare-ai";
import { executeOpenAICompatible } from "@/adapters/openai-compatible";
import { getValidAntigravityAccessToken } from "@/oauth/antigravity";
import { markKeyModelUnavailable, markKeyRateLimited, selectCredentialForAttempt } from "./keyPool";
import { classifyUpstreamFailure } from "./errorScope";
import { getAdminConfig } from "@/admin/store";
import { getProviderConfig, registerCustomProvider, PROVIDER_REGISTRY } from "@/config/providers";
import { normalizeProviderId } from "@/config/providerAliases";
import { applyRoutingStrategy, recordCandidateSuccess, type TargetCandidate } from "./strategies";
import { injectToolCallingPrompt, postProcessEmulatedResponse, completionToSSE } from "@/adapters/toolEmulation";
import { withDeadline, UpstreamTimeout, boundedInt } from "./resilience";
import { enforceRateLimit } from "./rateLimiter";
import { getCachedResponse, cacheResponse } from "./responseCache";
import { recordUsage, checkBudget } from "./costTracker";
import { isProviderAvailable, recordProviderFailure, recordProviderSuccess } from "./circuitBreaker";
import type { ChatCompletionRequest } from "@/types/openai";
import type { EnvBindings } from "@/types/provider";
import type { AdminConfig } from "@/admin/store";
import {
  forbidden,
  isModelAllowed,
  isPrincipalRestricted,
  type AuthPrincipal,
} from "@/admin/auth";

function isCandidateAllowed(provider: string, modelName: string, adminCfg?: AdminConfig): boolean {
  if (!adminCfg) return true;
  if (adminCfg.providerStates?.[provider]?.enabled === false) return false;
  if (adminCfg.modelStates?.[`${provider}/${modelName}`]?.enabled === false) return false;
  if (adminCfg.modelStates?.[modelName]?.enabled === false) return false;
  if (adminCfg.removedModels?.[provider]?.includes(modelName)) return false;
  return true;
}

export function resolveCandidates(
  request: ChatCompletionRequest,
  adminCfg?: AdminConfig,
  principal?: AuthPrincipal | null
): { candidates: TargetCandidate[]; comboStrategy?: string } {
  const model = (request.model || "").trim();
  if (!model) return { candidates: [] };

  // 1. Smart combos
  if (adminCfg?.combos?.[model]?.enabled) {
    if (principal && !isModelAllowed(principal, model)) {
      return { candidates: [] };
    }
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
    };
  }

  // 2. Explicit Cloudflare Workers AI prefix (@cf/...)
  if (model.startsWith("@cf/")) {
    const provider = "cloudflare-ai";
    if (
      isCandidateAllowed(provider, model, adminCfg) &&
      (!principal || isModelAllowed(principal, model, provider))
    ) {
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
      };
    }
    return { candidates: [] };
  }

  // 3. Gateway prefix vs model namespace disambiguation:
  //    "groq/llama-3.3-70b-versatile" -> prefix "groq" is the provider
  //    "openai/gpt-oss-120b"          -> prefix "openai" is the model namespace served by Groq
  if (model.includes("/")) {
    const slashIdx = model.indexOf("/");
    const rawPrefix = model.slice(0, slashIdx);
    const providerId = normalizeProviderId(rawPrefix);

    const isKnownProvider =
      Boolean(PROVIDER_REGISTRY[providerId]) ||
      Boolean(adminCfg?.customProviders?.[providerId]) ||
      Boolean(getProviderConfig(providerId));

    if (isKnownProvider) {
      const subModel = model.slice(slashIdx + 1);

      const provAllModels = [
        ...(PROVIDER_REGISTRY[providerId]?.models || []),
        ...(getStaticCatalog(providerId) || []),
        ...(adminCfg?.customModels?.[providerId] || []),
        ...(adminCfg?.customProviders?.[providerId]?.models || []),
      ];

      const isCustomGenericProvider =
        Boolean(adminCfg?.customProviders?.[providerId]) && !PROVIDER_REGISTRY[providerId];

      const subModelInCatalog =
        isCustomGenericProvider || provAllModels.includes(subModel) || provAllModels.includes(model);

      if (subModelInCatalog) {
        const normalizedModel = providerId === rawPrefix ? model : `${providerId}/${subModel}`;
        if (
          isCandidateAllowed(providerId, model, adminCfg) &&
          isCandidateAllowed(providerId, subModel, adminCfg) &&
          (!principal || isModelAllowed(principal, normalizedModel, providerId))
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
          };
        }
        return { candidates: [] };
      }
    }
  }

  // 4. Unprefixed model: search active built-in providers
  for (const [pId, prov] of Object.entries(PROVIDER_REGISTRY)) {
    if (!isCandidateAllowed(pId, model, adminCfg)) continue;
    if (principal && !isModelAllowed(principal, model, pId)) continue;

    const baseModels = prov.models?.length > 0 ? prov.models : getStaticCatalog(pId);
    const customModels = adminCfg?.customModels?.[pId] || [];
    if (baseModels.includes(model) || customModels.includes(model)) {
      const enriched = enrichModelMetadata(pId, model);
      return {
        candidates: [
          {
            provider: pId,
            model,
            weight: 1,
            priority: 1,
            cost: enriched.pricing?.input_per_million ?? 0,
          },
        ],
      };
    }
  }

  // 5. Unprefixed model in active custom providers
  if (adminCfg?.customProviders) {
    for (const [cpId, cp] of Object.entries(adminCfg.customProviders)) {
      if (!isCandidateAllowed(cpId, model, adminCfg)) continue;
      if (principal && !isModelAllowed(principal, model, cpId)) continue;
      const allModels = [...(cp.models || []), ...(adminCfg.customModels?.[cpId] || [])];
      if (allModels.includes(model)) {
        return {
          candidates: [
            {
              provider: cpId,
              model,
              weight: 1,
              priority: 1,
              cost: cp.costPerMillionInput ?? 0,
            },
          ],
        };
      }
    }
  }

  // 6. No silent fallback to gpt-4o: return empty list -> 400 Bad Request
  return { candidates: [] };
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

function sanitiseError(raw: string, provider: string, status: number): string {
  if (status === 429) return `Provider ${provider} rate-limited (429)`;
  if (status === 401 || status === 403) return `Provider ${provider} auth error (${status})`;
  if (status >= 500) return `Provider ${provider} server error (${status})`;
  const safe = raw.replace(/[A-Za-z0-9_-]{20,}/g, "***").slice(0, 120);
  return `Provider ${provider} error (${status}): ${safe}`;
}

function extractTokenUsage(body: any): { prompt: number; completion: number } {
  const usage = body?.usage || {};
  return {
    prompt: usage.prompt_tokens || usage.input_tokens || 0,
    completion: usage.completion_tokens || usage.output_tokens || 0,
  };
}

export async function dispatchWithCascade(
  request: ChatCompletionRequest,
  env: EnvBindings,
  ctx?: ExecutionContext,
  principal?: AuthPrincipal
): Promise<Response> {
  const adminCfg = await getAdminConfig(env);

  if (adminCfg.customProviders) {
    for (const cp of Object.values(adminCfg.customProviders)) {
      registerCustomProvider(cp.id, cp as any);
    }
  }

  if (principal) {
    if (request.model && !isRequestModelAllowed(request.model, adminCfg, principal)) {
      return forbidden(request.model);
    }
    const rlBlocked = await enforceRateLimit(
      env,
      principal,
      ctx,
      adminCfg.gatewaySettings?.enableQuotaSharing
    );
    if (rlBlocked) return rlBlocked;

    const budget =
      principal.kind === "virtual"
        ? {
            dailyLimitUsd: adminCfg.virtualKeys?.[principal.id]?.dailyBudgetUsd,
            monthlyLimitUsd: adminCfg.virtualKeys?.[principal.id]?.monthlyBudgetUsd,
          }
        : undefined;
    if (budget) {
      const budgetBlocked = await checkBudget(env, principal, budget);
      if (budgetBlocked) return budgetBlocked;
    }
  }

  const cached = await getCachedResponse(request);
  if (cached) return cached;

  const { candidates, comboStrategy } = resolveCandidates(request, adminCfg, principal);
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
  const ordered = applyRoutingStrategy(candidates, strategyName, request.model);

  const maxRetries = boundedInt(env.MAX_RETRIES, 3, 1, 10);
  const candidateTimeout = boundedInt(env.CASCADE_TIMEOUT_MS, 45000, 5000, 120000);
  const cbGlobalEnabled = adminCfg.gatewaySettings?.enableCircuitBreaker !== false;
  const cbDisabledSet = new Set(adminCfg.gatewaySettings?.disabledCircuitProviders || []);

  const hasTools = !!request.tools?.length;
  const wantedStream = request.stream ?? false;
  const attempts: Array<{ provider: string; model: string; status: number; message: string }> = [];

  for (const candidate of ordered) {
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
      const credential = await selectCredentialForAttempt(env, candidate.provider, candidate.model, triedKeys);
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
          adminCfg.customProviders?.[candidate.provider]?.baseUrl ||
          (candidate.provider === "azure" ? env.AZURE_OPENAI_ENDPOINT : undefined);

        let response: Response;
        try {
          response = await withDeadline(async (signal) => {
            if (candidate.provider === "cloudflare-ai") {
              return executeCloudflareAI(outbound, env.AI, candidate.model);
            }
            if (candidate.provider === "antigravity") {
              const antigravResult = await getValidAntigravityAccessToken(env, credential);
              if (!antigravResult?.accessToken) throw new Error("Antigravity: no valid access token");
              return executeAntigravityRequest(
                outbound,
                antigravResult.accessToken,
                antigravResult.projectId || "",
                candidate.model,
                customBaseUrl,
                signal
              );
            }
            const customProtocol = adminCfg.customProviders?.[candidate.provider]?.protocol;
            return executeOpenAICompatible(
              outbound,
              candidate.provider,
              apiKey,
              candidate.model,
              customBaseUrl,
              customProtocol,
              signal
            );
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
          recordCandidateSuccess(candidate);

          if (needsToolEmulation) {
            try {
              const json = await response.json();
              const processed = postProcessEmulatedResponse(json, request);

              if (principal && ctx) {
                const usage = extractTokenUsage(processed);
                ctx.waitUntil(recordUsage(env, principal, candidate.provider, usage.prompt, usage.completion));
              }

              if (wantedStream) return completionToSSE(processed);
              const respBody = new Response(JSON.stringify(processed), {
                headers: { "Content-Type": "application/json" },
              });
              if (ctx) ctx.waitUntil(cacheResponse(request, respBody.clone(), env));
              return respBody;
            } catch {
              return Response.json(
                { error: { message: "Upstream returned invalid response", type: "upstream_error" } },
                { status: 502 }
              );
            }
          }

          if (principal && ctx) {
            const cloned = response.clone();
            ctx.waitUntil(
              (async () => {
                try {
                  const body = await cloned.json();
                  const usage = extractTokenUsage(body);
                  await recordUsage(env, principal!, candidate.provider, usage.prompt, usage.completion);
                } catch {}
              })()
            );
          }
          if (ctx && !wantedStream) ctx.waitUntil(cacheResponse(request, response.clone(), env));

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
          const p = markKeyModelUnavailable(env, apiKey, candidate.model, failure.cooldownSec ?? 3600);
          if (ctx) ctx.waitUntil(p);
          else await p;
          continue;
        }
        if (failure.scope === "transient") {
          if (cbEnabled) await recordProviderFailure(env, candidate.provider, ctx);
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

  console.warn("Cascade exhausted:", JSON.stringify(attempts));
  return Response.json(
    {
      error: {
        message: "All providers failed. Please try again later.",
        type: "cascade_exhausted",
        attempts: attempts.map((a) => ({ provider: a.provider, model: a.model, status: a.status })),
      },
    },
    { status: 502 }
  );
}
