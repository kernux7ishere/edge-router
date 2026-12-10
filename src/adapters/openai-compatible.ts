// Unified HTTP chat adapter supporting OpenAI-compatible, Anthropic Messages, OpenAI Responses, and Gemini REST.

import { getProviderConfig } from "@/config/providers";
import {
  GEMINI_NATIVE_BASE_URL,
  GEMINI_OPENAI_COMPAT_BASE_URL,
  normalizeProviderId,
  resolveGeminiSurface,
  stripTrailingSlashes,
} from "@/config/providerAliases";
import { proxiedFetch } from "@/config/upstreamProxy";
import { rewriteRawModel } from "@/routing/rawBody";
import {
  createGeminiToOpenAISseStream,
  formatGeminiToOpenAI,
  formatOpenAIToGemini,
} from "./gemini";
import { buildGeminiThinkingConfig, geminiCompatReasoningEffort } from "./geminiThinking";
import {
  createAnthropicToOpenAITransformStream,
  formatAnthropicToOpenAIResponse,
  formatOpenAIToAnthropicRequest,
} from "./anthropic";
import { executeResponsesUpstream } from "./responses";
import { aggregateOpenAISseToJson } from "./sseAggregate";
import { SSE_RESPONSE_HEADERS, stripGatewayRequestFields } from "./sseStream";
import type { ChatCompletionRequest } from "@/types/openai";
import type { EnvBindings, ProviderConfig } from "@/types/provider";
import {
  EGRESS_HEADER,
  EGRESS_LOCATION_HEADER,
  egressFetchWithFallback,
  tagEgressHeaders,
  type EgressSetting,
} from "@/routing/egress";

export type ParsedCredential = {
  token: string;
  apiKey?: string;
  accessToken?: string;
  orgId?: string;
  deviceId?: string;
  chatgptAccountId?: string;
  region?: string;
  authMethod?: string;
};

/** Returns only own enumerable `[key, value]` pairs, ignoring prototype keys. */
export function ownEntries<T>(table: Record<string, T> | undefined): Array<[string, T]> {
  if (!table) return [];
  const entries = Object.entries(table);
  const owned: Array<[string, T]> = [];
  for (let i = 0; i < entries.length; i++) {
    if (Object.prototype.hasOwnProperty.call(table, entries[i][0])) {
      owned.push(entries[i]);
    }
  }
  return owned;
}

export function parseCredentialPayload(raw: string): ParsedCredential {
  const trimmed = raw ? raw.trim() : "";
  if (!trimmed.startsWith("{")) return { token: trimmed };

  try {
    const obj = JSON.parse(trimmed);
    const meta = obj.providerSpecificData ?? {};
    const token = String(
      obj.accessToken || obj.access_token || obj.apiKey || obj.api_key || obj.token || "",
    ).trim();
    return {
      token,
      apiKey: obj.apiKey || obj.api_key,
      accessToken: obj.accessToken || obj.access_token,
      orgId: obj.orgId || meta.orgId,
      deviceId: obj.deviceId || meta.deviceId,
      chatgptAccountId:
        obj.chatgptAccountId ||
        obj.workspaceId ||
        obj.accountId ||
        meta.chatgptAccountId ||
        meta.workspaceId,
      region: obj.region || meta.region,
      authMethod: obj.authMethod || meta.authMethod,
    };
  } catch {
    return { token: trimmed };
  }
}

export function applyHeaderHooks(
  hooks: string[] | undefined,
  headers: Record<string, string>,
  cred: ParsedCredential,
  _providerId: string,
): void {
  if (!hooks?.length) return;
  for (let i = 0; i < hooks.length; i++) {
    if (hooks[i] === "kimiHeaders") {
      headers["X-Msh-Platform"] = "kimi_cli";
      headers["X-Msh-Version"] = "1.12.0";
      headers["X-Msh-Device-Name"] = "edgerouter";
      headers["X-Msh-Device-Model"] = "cloudflare-worker";
      headers["X-Msh-Device-Id"] = cred.deviceId || "edgerouter-worker";
    }
  }
}

function applyPayloadQuirks(
  payload: Record<string, unknown>,
  quirks: ProviderConfig["quirks"],
): Record<string, unknown> {
  if (!quirks?.dropClientMetadata) return payload;
  const { client_metadata: _dropped, ...rest } = payload;
  return rest;
}

function collectDiagnosticHeaders(upstream: Response): Record<string, string> {
  const out: Record<string, string> = {
    "Content-Type": upstream.headers.get("Content-Type") || "application/json",
  };
  const egress = upstream.headers.get(EGRESS_HEADER);
  if (egress) out[EGRESS_HEADER] = egress;
  const loc = upstream.headers.get(EGRESS_LOCATION_HEADER);
  if (loc) out[EGRESS_LOCATION_HEADER] = loc;
  return out;
}

async function sendWithRouting(
  env: EnvBindings | undefined,
  providerId: string,
  url: string,
  init: RequestInit,
  proxyUrl?: string,
  upstreamProxyUrl?: string,
  egressSetting?: EgressSetting,
): Promise<Response> {
  if (proxyUrl || upstreamProxyUrl) {
    const res = await proxiedFetch(url, init, proxyUrl, upstreamProxyUrl);
    return tagEgressHeaders(res, "direct", providerId);
  }
  const routed = await egressFetchWithFallback(env, providerId, url, init, undefined, egressSetting);
  return tagEgressHeaders(routed.response, routed.egress, providerId);
}

async function executeGeminiRest(params: {
  request: ChatCompletionRequest;
  provider?: ProviderConfig;
  token: string;
  modelName: string;
  overrideBaseUrl?: string;
  signal?: AbortSignal;
  proxyUrl?: string;
  upstreamProxyUrl?: string;
  env?: EnvBindings;
  egressSetting?: EgressSetting;
}): Promise<Response> {
  const {
    request,
    provider,
    token,
    modelName,
    overrideBaseUrl,
    signal,
    proxyUrl,
    upstreamProxyUrl,
    env,
    egressSetting,
  } = params;

  const streaming = Boolean(request.stream);
  const bareModel = modelName.startsWith("gemini/") ? modelName.slice(7) : modelName;
  const nativeBase = stripTrailingSlashes(overrideBaseUrl || provider?.baseUrl || GEMINI_NATIVE_BASE_URL);
  const useCompat = resolveGeminiSurface(nativeBase, token) === "openai";

  const url = useCompat
    ? `${GEMINI_OPENAI_COMPAT_BASE_URL}/chat/completions`
    : `${nativeBase}/models/${bareModel}:${streaming ? "streamGenerateContent?alt=sse&" : "generateContent?"}key=${encodeURIComponent(token)}`;

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  let body: string;

  if (useCompat) {
    headers.Authorization = `Bearer ${token}`;
    body = JSON.stringify({
      ...stripGatewayRequestFields(request as unknown as Record<string, unknown>),
      model: bareModel,
      reasoning_effort: geminiCompatReasoningEffort(bareModel, request.reasoning_effort),
    });
  } else {
    const geminiPayload = formatOpenAIToGemini(request);
    const genCfg = (geminiPayload.generationConfig as Record<string, unknown>) || {};
    if (bareModel.toLowerCase().startsWith("gemma-")) {
      const clientMax = Number(request.max_tokens ?? request.max_completion_tokens ?? 0);
      genCfg.maxOutputTokens = Math.min(8192, Math.max(1024, clientMax));
    }
    const thinkingCfg = buildGeminiThinkingConfig(bareModel, request.reasoning_effort);
    if (thinkingCfg) genCfg.thinkingConfig = thinkingCfg;
    geminiPayload.generationConfig = genCfg;
    body = JSON.stringify(geminiPayload);
  }

  const res = await sendWithRouting(
    env,
    "gemini",
    url,
    { method: "POST", headers, body, signal },
    proxyUrl,
    upstreamProxyUrl,
    egressSetting,
  );

  if (!res.ok) {
    const errText = await res.text();
    return Response.json(
      { error: { message: `Gemini Error (${res.status}): ${errText}`, status: res.status } },
      { status: res.status },
    );
  }

  const egressTag = res.headers.get(EGRESS_HEADER);
  if (!streaming) {
    const json = await res.json();
    const openAiPayload = useCompat ? json : formatGeminiToOpenAI(json, modelName);
    return Response.json(openAiPayload, {
      headers: egressTag ? { [EGRESS_HEADER]: egressTag } : undefined,
    });
  }

  const sseHeaders: Record<string, string> = {
    ...SSE_RESPONSE_HEADERS,
    ...(egressTag ? { [EGRESS_HEADER]: egressTag } : {}),
  };

  if (useCompat) {
    return new Response(res.body, { headers: sseHeaders });
  }
  if (!res.body) {
    return new Response("Missing response body", { status: 500 });
  }
  return new Response(res.body.pipeThrough(createGeminiToOpenAISseStream(modelName, false)), {
    headers: sseHeaders,
  });
}

function stripProviderPrefix(
  modelName: string,
  providerId: string,
  provider?: ProviderConfig,
): string {
  const candidates = [providerId];
  if (provider?.alias) candidates.push(provider.alias);
  if (provider?.aliases) candidates.push(...provider.aliases);

  for (let i = 0; i < candidates.length; i++) {
    const prefix = `${candidates[i]}/`;
    if (modelName.startsWith(prefix)) {
      return modelName.slice(prefix.length) || modelName;
    }
  }
  return modelName;
}

export async function executeOpenAICompatible(
  request: ChatCompletionRequest,
  providerId: string,
  apiKey: string,
  modelName: string,
  overrideBaseUrl?: string,
  overrideProtocol?: string,
  signal?: AbortSignal,
  proxyUrl?: string,
  upstreamProxyUrl?: string,
  rawBody?: string,
  env?: EnvBindings,
  egressSetting?: EgressSetting,
): Promise<Response> {
  const canonicalId = normalizeProviderId(providerId);
  const provider = getProviderConfig(canonicalId);
  if (!provider && !overrideBaseUrl) {
    throw new Error(`Unknown provider with no baseUrl configured: ${canonicalId}`);
  }

  const cred = parseCredentialPayload(apiKey);
  const token = cred.token;

  if (canonicalId === "gemini") {
    return executeGeminiRest({
      request,
      provider,
      token,
      modelName,
      overrideBaseUrl,
      signal,
      proxyUrl,
      upstreamProxyUrl,
      env,
      egressSetting,
    });
  }

  const targetModel = stripProviderPrefix(modelName, canonicalId, provider);
  const defaultProtocol =
    overrideProtocol || provider?.protocol || (provider?.authType === "anthropic" ? "anthropic" : "openai");
  const effectiveProtocol = provider?.modelProtocols?.[targetModel] || defaultProtocol;

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(provider?.headers || {}),
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (canonicalId === "openrouter") headers["X-Title"] = "EdgeRouter";
  applyHeaderHooks(provider?.headerHooks, headers, cred, canonicalId);

  // OpenAI Responses API surface
  if (effectiveProtocol === "openai-responses") {
    const respUrl = overrideBaseUrl || provider?.responsesUrl || provider?.baseUrl || "";
    if (!respUrl) throw new Error(`Provider ${canonicalId} has no responsesUrl configured`);
    return executeResponsesUpstream({
      url: respUrl,
      headers,
      request,
      modelName: targetModel,
      forceStream: provider?.forceStream,
      includeTemperature: true,
      includeMaxOutputTokens: true,
      signal,
      proxyUrl,
      upstreamProxyUrl,
    });
  }

  // Anthropic Messages API surface
  if (effectiveProtocol === "anthropic") {
    if (provider?.authType === "bearer" || Boolean(cred.accessToken)) {
      if (token) headers.Authorization = `Bearer ${token}`;
      delete headers["x-api-key"];
    } else {
      headers["x-api-key"] = token;
      delete headers.Authorization;
    }
    if (!headers["anthropic-version"]) headers["anthropic-version"] = "2023-06-01";

    const rawBase = stripTrailingSlashes(overrideBaseUrl || provider?.messagesUrl || provider?.baseUrl || "");
    if (!rawBase) throw new Error(`Provider ${canonicalId} has no baseUrl configured`);
    let endpoint = rawBase.endsWith("/messages") ? rawBase : `${rawBase}/messages`;
    if (provider?.urlSuffix && !endpoint.includes("?")) endpoint += provider.urlSuffix;

    const upstreamRes = await proxiedFetch(
      endpoint,
      {
        method: "POST",
        headers: {
          ...headers,
          Accept: request.stream ? "text/event-stream" : "application/json",
        },
        body: JSON.stringify(formatOpenAIToAnthropicRequest(request, targetModel)),
        signal,
      },
      proxyUrl,
      upstreamProxyUrl,
    );

    if (!upstreamRes.ok) {
      const errText = await upstreamRes.text().catch(() => "");
      return new Response(
        errText || JSON.stringify({ error: { message: `Anthropic HTTP ${upstreamRes.status}` } }),
        {
          status: upstreamRes.status,
          headers: { "Content-Type": upstreamRes.headers.get("Content-Type") || "application/json" },
        },
      );
    }

    if (!request.stream) {
      const json = await upstreamRes.json().catch(() => ({}));
      return Response.json(formatAnthropicToOpenAIResponse(json, modelName));
    }

    return new Response(
      upstreamRes.body ? upstreamRes.body.pipeThrough(createAnthropicToOpenAITransformStream(modelName)) : null,
      { status: 200, headers: { ...SSE_RESPONSE_HEADERS } },
    );
  }

  // Standard OpenAI-compatible Chat Completions surface
  const rawBase = stripTrailingSlashes(overrideBaseUrl || provider?.baseUrl || "");
  if (!rawBase) throw new Error(`Provider ${canonicalId} has no baseUrl configured`);
  const endpoint = rawBase.endsWith("/chat/completions") ? rawBase : `${rawBase}/chat/completions`;

  const forceStream = Boolean(provider?.forceStream);
  const streamValue = forceStream ? true : Boolean(request.stream);

  const canReuseRaw =
    rawBody != null &&
    !(provider?.quirks && Object.keys(provider.quirks).length > 0) &&
    !provider?.headerHooks?.length &&
    !forceStream;
  const rewritten = canReuseRaw ? rewriteRawModel(rawBody!, targetModel) : null;

  const serializedBody =
    rewritten ??
    JSON.stringify(
      applyPayloadQuirks(
        {
          ...stripGatewayRequestFields(request as unknown as Record<string, unknown>),
          model: targetModel,
          stream: streamValue,
        },
        provider?.quirks,
      ),
    );

  const upstreamResponse = await sendWithRouting(
    env,
    canonicalId,
    endpoint,
    {
      method: "POST",
      headers: {
        ...headers,
        Accept: streamValue ? "text/event-stream" : "application/json",
      },
      body: serializedBody,
      signal,
    },
    proxyUrl,
    upstreamProxyUrl,
    egressSetting,
  );

  if (!upstreamResponse.ok) {
    const errBody = await upstreamResponse.text().catch(() => "");
    return new Response(errBody, {
      status: upstreamResponse.status,
      headers: collectDiagnosticHeaders(upstreamResponse),
    });
  }

  if (streamValue) {
    const sseRes = new Response(upstreamResponse.body, {
      status: upstreamResponse.status,
      headers: {
        ...SSE_RESPONSE_HEADERS,
        ...collectDiagnosticHeaders(upstreamResponse),
      },
    });
    return request.stream ? sseRes : aggregateOpenAISseToJson(sseRes, modelName);
  }

  const respText = await upstreamResponse.text();
  if (provider?.quirks?.clineEnvelope) {
    try {
      const parsed = JSON.parse(respText);
      if (parsed?.success === true && parsed.data && typeof parsed.data === "object") {
        return new Response(JSON.stringify(parsed.data), {
          status: upstreamResponse.status,
          headers: collectDiagnosticHeaders(upstreamResponse),
        });
      }
    } catch {
      // Fall through with original response text
    }
  }

  return new Response(respText, {
    status: upstreamResponse.status,
    headers: collectDiagnosticHeaders(upstreamResponse),
  });
}
