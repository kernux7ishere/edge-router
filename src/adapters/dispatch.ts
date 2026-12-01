import { getProviderConfig } from "@/config/providers";
import { normalizeProviderId } from "@/config/providerAliases";
import { getValidAntigravityAccessToken } from "@/oauth/antigravity";
import { getValidProviderAccessToken, parseStoredOAuthCredential } from "@/oauth/config";
import type { ChatCompletionRequest } from "@/types/openai";
import type { EnvBindings } from "@/types/provider";
import { executeAntigravityRequest } from "./antigravity";
import { executeBedrockRequest, executeKiroRequest } from "./aws";
import { executeCloudflareAI } from "./cloudflare-ai";
import { executeOllamaRequest } from "./ollama";
import { executeOpenAICompatible } from "./openai-compatible";
import {
  executeCommandCodeRequest,
  executeGeminiCliRequest,
  executeGithubCopilotRequest,
  executeTraeRequest,
  executeZedRequest,
} from "./specialProviders";
import { executeVertexRequest } from "./vertex";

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
   * Raw JSON body of the original request. When present and the provider is a
   * plain OpenAI-compatible surface needing no body rewrite, the adapter sends
   * this (with only `model` swapped) instead of re-serializing `request`.
   */
  rawBody?: string;
  signal?: AbortSignal;
}): Promise<Response> {
  const providerId = normalizeProviderId(opts.providerId);
  const { request, env, modelName, customBaseUrl, customProtocol, proxyUrl, upstreamProxyUrl, rawBody, signal } = opts;

  if (providerId === "cloudflare-ai") {
    return executeCloudflareAI(request, env.AI, modelName);
  }

  if (providerId === "antigravity") {
    const antigravResult = await getValidAntigravityAccessToken(
      env,
      opts.apiKey ? { apiKey: opts.apiKey } : undefined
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
      signal
    );
  }

  const provCfg = getProviderConfig(providerId);
  const effectiveKey = provCfg?.hasOAuth
    ? await getValidProviderAccessToken(env, providerId, opts.apiKey)
    : opts.apiKey;

  const protocol = customProtocol || provCfg?.protocol;

  if (providerId === "kiro" || protocol === "kiro") {
    return executeKiroRequest(request, env, effectiveKey, modelName, customBaseUrl, signal);
  }

  if (providerId === "bedrock" || providerId === "bedrock-xai" || protocol === "bedrock" || protocol === "bedrock-xai") {
    return executeBedrockRequest(
      request,
      providerId === "bedrock-xai" ? "bedrock-xai" : "bedrock",
      effectiveKey,
      modelName,
      customBaseUrl,
      signal
    );
  }

  if (providerId === "vertex" || providerId === "vertex-partner" || protocol === "vertex" || protocol === "vertex-partner") {
    return executeVertexRequest(
      request,
      providerId === "vertex-partner" ? "vertex-partner" : "vertex",
      env,
      effectiveKey,
      modelName,
      customBaseUrl,
      signal
    );
  }

  if (providerId === "ollama" || protocol === "ollama") {
    return executeOllamaRequest(
      request,
      effectiveKey,
      modelName,
      customBaseUrl || provCfg?.baseUrl,
      signal
    );
  }

  if (providerId === "gemini-cli" || protocol === "gemini-cli") {
    const parsed = parseStoredOAuthCredential(effectiveKey);
    const accessToken = parsed?.accessToken || parsed?.access_token || effectiveKey;
    const projectId = parsed?.projectId || parsed?.project_id || "";
    return executeGeminiCliRequest(request, accessToken, projectId, modelName, customBaseUrl, signal);
  }

  if (providerId === "github") {
    return executeGithubCopilotRequest(request, env, effectiveKey, modelName, customBaseUrl, signal);
  }

  if (providerId === "commandcode" || protocol === "commandcode") {
    return executeCommandCodeRequest(request, effectiveKey, modelName, customBaseUrl, signal);
  }

  if (providerId === "trae" || protocol === "trae") {
    return executeTraeRequest(request, effectiveKey, modelName, customBaseUrl, signal);
  }

  if (providerId === "zed" || protocol === "zed") {
    return executeZedRequest(request, env, effectiveKey, modelName, customBaseUrl, signal);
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
    env
  );
}
