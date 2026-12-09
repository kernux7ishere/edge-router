import { getProviderConfig } from "@/config/providers";
import { normalizeProviderId } from "@/config/providerAliases";
import { selectAntigravityProxy, type AntigravityEgress } from "@/config/antigravityEgress";
import { egressFetchWithFallback, type EgressSetting } from "@/routing/egress";
import { getValidAntigravityAccessToken } from "@/oauth/antigravity";
import { getValidProviderAccessToken } from "@/oauth/config";
import type { ChatCompletionRequest } from "@/types/openai";
import type { EnvBindings } from "@/types/provider";
import { executeAntigravityRequest } from "./antigravity";
import { executeCloudflareAI } from "./cloudflare-ai";
import { executeOllamaRequest } from "./ollama";
import { executeOpenAICompatible } from "./openai-compatible";
import { executeGithubCopilotRequest } from "./specialProviders";

export async function executeProviderRequest(opts: {
  request: ChatCompletionRequest;
  env: EnvBindings;
  providerId: string;
  apiKey: string;
  modelName: string;
  customBaseUrl?: string;
  customProtocol?: string;
  /** Optional egress relay URL for this provider (see config/upstreamProxy). */
  proxyUrl?: string;
  /** Optional HTTP/SOCKS5 upstream proxy the relay should dial. */
  upstreamProxyUrl?: string;
  /**
   * Per-provider egress setting (`providerSettings[id].egressMode` /
   * `egressRegion`). Undefined keeps the historical default: `gemini` through
   * the Durable Object, everything else direct.
   */
  egressSetting?: EgressSetting;
  /**
   * Raw JSON body of the original request. When present and the provider is a
   * plain OpenAI-compatible surface needing no body rewrite, the adapter sends
   * this (with only `model` swapped) instead of re-serializing `request`.
   */
  rawBody?: string;
  signal?: AbortSignal;
}): Promise<Response> {
  const providerId = normalizeProviderId(opts.providerId);
  const { request, env, modelName, customBaseUrl, customProtocol, proxyUrl, upstreamProxyUrl, rawBody, signal, egressSetting } = opts;

  if (providerId === "cloudflare-ai") {
    return executeCloudflareAI(request, env.AI, modelName, env);
  }

  if (providerId === "antigravity") {
    // The upstream proxy can come from a Proxy Pool (resolved in the cascade)
    // or from the sticky AGY_PROXY_URLS list. Prefer the per-request pool.
    const upstreamProxyUrl =
      opts.upstreamProxyUrl || selectAntigravityProxy(opts.apiKey, env.AGY_PROXY_URLS);
    if (env.AGY_REQUIRE_PROXY === "true" && !opts.proxyUrl && !upstreamProxyUrl) {
      throw new Error(
        "Antigravity is configured to require a proxy, but none is available. " +
          "Set AGY_PROXY_URLS, a Proxy Pool assignment, or disable AGY_REQUIRE_PROXY."
      );
    }
    const egress: AntigravityEgress = {
      env,
      relayUrl: opts.proxyUrl,
      upstreamProxyUrl,
      // Only used when no manual relay/proxy wins (see `antigravityFetch`).
      doSetting: egressSetting,
    };

    const antigravResult = await getValidAntigravityAccessToken(
      env,
      opts.apiKey ? { apiKey: opts.apiKey } : undefined,
      egress
    );
    if (!antigravResult?.accessToken) {
      throw new Error("Antigravity: no valid access token");
    }
    return executeAntigravityRequest(
      request,
      antigravResult.accessToken,
      antigravResult.projectId || "",
      modelName,
      customBaseUrl,
      signal,
      egress
    );
  }

  const provCfg = getProviderConfig(providerId);
  const effectiveKey = provCfg?.hasOAuth
    ? await getValidProviderAccessToken(env, providerId, opts.apiKey)
    : opts.apiKey;

  const protocol = customProtocol || provCfg?.protocol;

  if (providerId === "ollama" || protocol === "ollama") {
    return executeOllamaRequest(
      request,
      effectiveKey,
      modelName,
      customBaseUrl || provCfg?.baseUrl,
      signal,
      env,
      egressSetting
    );
  }

  if (providerId === "github") {
    return executeGithubCopilotRequest(request, env, effectiveKey, modelName, customBaseUrl, signal, egressSetting);
  }

  return executeOpenAICompatible(
    request,
    providerId,
    effectiveKey,
    modelName,
    customBaseUrl,
    customProtocol,
    signal,
    proxyUrl,
    upstreamProxyUrl,
    rawBody,
    env,
    egressSetting
  );
}
