import { getProviderConfig } from "@/config/providers";
import { GEMINI_OPENAI_COMPAT_BASE_URL, normalizeProviderId, resolveGeminiSurface } from "@/config/providerAliases";
import { proxiedFetch } from "@/config/upstreamProxy";
import { rewriteRawModel } from "@/routing/rawBody";
import { formatGeminiSSEChunkToOpenAI, formatGeminiToOpenAI, formatOpenAIToGemini } from "./gemini";
import { buildGeminiThinkingConfig, geminiCompatReasoningEffort } from "./geminiThinking";
import {
  createAnthropicToOpenAITransformStream,
  formatAnthropicToOpenAIResponse,
  formatOpenAIToAnthropicRequest,
} from "./anthropic";
import { executeResponsesUpstream } from "./responses";
import { aggregateOpenAISseToJson } from "./sseAggregate";
import type { ChatCompletionRequest } from "@/types/openai";
import type { EnvBindings } from "@/types/provider";
import {
  EGRESS_HEADER,
  EGRESS_LOCATION_HEADER,
  egressFetchWithFallback,
  tagEgressHeaders,
} from "@/routing/egress";

/** `Object.entries`-like iteration that skips inherited members (e.g. `toString`). */
export function ownEntries<T>(table: Record<string, T> | undefined): Array<[string, T]> {
  if (!table) return [];
  return Object.entries(table).filter(([key]) => Object.prototype.hasOwnProperty.call(table, key));
}

export function parseCredentialPayload(raw: string): {
  token: string;
  apiKey?: string;
  accessToken?: string;
  orgId?: string;
  deviceId?: string;
  chatgptAccountId?: string;
  region?: string;
  authMethod?: string;
} {
  const trimmed = (raw || "").trim();
  if (trimmed.startsWith("{")) {
    try {
      const p = JSON.parse(trimmed);
      const token = String(p.accessToken || p.access_token || p.apiKey || p.api_key || p.token || "").trim();
      return {
        token,
        apiKey: p.apiKey || p.api_key,
        accessToken: p.accessToken || p.access_token,
        orgId: p.orgId || p.providerSpecificData?.orgId,
        deviceId: p.deviceId || p.providerSpecificData?.deviceId,
        chatgptAccountId:
          p.chatgptAccountId ||
          p.workspaceId ||
          p.accountId ||
          p.providerSpecificData?.chatgptAccountId ||
          p.providerSpecificData?.workspaceId,
        region: p.region || p.providerSpecificData?.region,
        authMethod: p.authMethod || p.providerSpecificData?.authMethod,
      };
    } catch {}
  }
  return { token: trimmed };
}

function resolveMultiEndpointProtocol(
  providerId: string,
  modelName: string,
  defaultProtocol: string
): string {
  const prov = getProviderConfig(providerId);
  return prov?.modelProtocols?.[modelName] || defaultProtocol;
}

export function applyHeaderHooks(
  hooks: string[] | undefined,
  headers: Record<string, string>,
  cred: ReturnType<typeof parseCredentialPayload>,
  providerId: string
): void {
  if (!hooks || hooks.length === 0) return;
  for (const hook of hooks) {
    if (hook === "kimiHeaders") {
      headers["X-Msh-Platform"] = "kimi_cli";
      headers["X-Msh-Version"] = "1.12.0";
      headers["X-Msh-Device-Name"] = "edgerouter";
      headers["X-Msh-Device-Model"] = "cloudflare-worker";
      headers["X-Msh-Device-Id"] = cred.deviceId || "edgerouter-worker";
    }
  }
}

function applyBodyQuirks(
  body: Record<string, unknown>,
  quirks: NonNullable<ReturnType<typeof getProviderConfig>>["quirks"]
): Record<string, unknown> {
  // Most providers need no body rewrite at all: avoid the extra object copy.
  if (!quirks) return body;
  const out = { ...body };
  if (quirks?.dropClientMetadata) {
    delete out.client_metadata;
  }
  return out;
}

/**
 * Executes requests against OpenAI-compatible, Anthropic-compatible, Responses API, or Google Gemini REST providers.
 */
/** The egress diagnostic headers of an upstream answer, carried onto the reply. */
function diagnosticHeaders(upstream: Response): Record<string, string> {
  const out: Record<string, string> = {
    "Content-Type": upstream.headers.get("Content-Type") || "application/json",
  };
  const egress = upstream.headers.get(EGRESS_HEADER);
  if (egress) out[EGRESS_HEADER] = egress;
  const location = upstream.headers.get(EGRESS_LOCATION_HEADER);
  if (location) out[EGRESS_LOCATION_HEADER] = location;
  return out;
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
  egressSetting?: import("@/routing/egress").EgressSetting
): Promise<Response> {
  providerId = normalizeProviderId(providerId);
  const provider = getProviderConfig(providerId);
  if (!provider && !overrideBaseUrl) {
    throw new Error(`Unknown provider with no baseUrl configured: ${providerId}`);
  }

  const cred = parseCredentialPayload(apiKey);
  const token = cred.token;

  // --- Special Case: Google Gemini REST API ---
  if (providerId === "gemini") {
    const isStream = request.stream ?? false;
    const cleanModel = modelName.replace(/^gemini\//, "");
    const nativeBase = (
      overrideBaseUrl ||
      provider?.baseUrl ||
      "https://generativelanguage.googleapis.com/v1beta"
    ).replace(/\/+$/, "");

    const surface = resolveGeminiSurface(nativeBase, token);
    const useOpenAICompat = surface === "openai";
    const base = useOpenAICompat ? GEMINI_OPENAI_COMPAT_BASE_URL : nativeBase;

    const url = useOpenAICompat
      ? `${base}/chat/completions`
      : isStream
        ? `${base}/models/${cleanModel}:streamGenerateContent?alt=sse&key=${encodeURIComponent(token)}`
        : `${base}/models/${cleanModel}:generateContent?key=${encodeURIComponent(token)}`;

    const geminiBody = formatOpenAIToGemini(request);
    if (cleanModel.toLowerCase().startsWith("gemma-")) {
      const genCfg = (geminiBody.generationConfig as Record<string, unknown>) || {};
      const clientMax = Number(request.max_tokens ?? request.max_completion_tokens ?? 0);
      genCfg.maxOutputTokens = Math.min(8192, Math.max(1024, clientMax));
      geminiBody.generationConfig = genCfg;
    }

    const thinkingConfig = buildGeminiThinkingConfig(cleanModel, request.reasoning_effort);
    if (thinkingConfig) {
      geminiBody.generationConfig = {
        ...((geminiBody.generationConfig as Record<string, unknown>) || {}),
        thinkingConfig,
      };
    }
    const compatReasoningEffort = geminiCompatReasoningEffort(cleanModel, request.reasoning_effort);

    const geminiInit = (() => {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (useOpenAICompat) headers.Authorization = `Bearer ${token}`;
      return {
        method: "POST",
        headers,
        body: JSON.stringify(
          useOpenAICompat
            ? {
                ...request,
                model: cleanModel,
                reasoning_effort: compatReasoningEffort,
                routing_strategy: undefined,
                output_style: undefined,
                enable_search: undefined,
                search_provider: undefined,
                fallbacks: undefined,
                compression: undefined,
              }
            : geminiBody
        ),
        signal,
      };
    })();

    // Gemini is geo-restricted: it is the only provider routed through the
    // pass-through egress Durable Object (US West). A manual relay/proxy still
    // wins, so operators are not locked out of their own egress.
    let res: Response;
    if (proxyUrl || upstreamProxyUrl) {
      res = tagEgressHeaders(
        await proxiedFetch(url, geminiInit, proxyUrl, upstreamProxyUrl),
        "direct",
        providerId,
      );
    } else {
      const routed = await egressFetchWithFallback(env, providerId, url, geminiInit, undefined, egressSetting);
      res = tagEgressHeaders(routed.response, routed.egress, providerId);
    }

    if (!res.ok) {
      const errText = await res.text();
      return new Response(
        JSON.stringify({
          error: {
            message: `Gemini Error (${res.status}): ${errText}`,
            status: res.status,
          },
        }),
        { status: res.status, headers: { "Content-Type": "application/json" } }
      );
    }

    if (!isStream) {
      const geminiJson = await res.json();
      const openAiJson = useOpenAICompat ? geminiJson : formatGeminiToOpenAI(geminiJson, modelName);
      // Keep the diagnostic egress header so callers can see the path used.
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      const egressTag = res.headers.get(EGRESS_HEADER);
      if (egressTag) headers[EGRESS_HEADER] = egressTag;
      return new Response(JSON.stringify(openAiJson), { headers });
    }

    if (useOpenAICompat) {
      const headers: Record<string, string> = {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      };
      const egressTag = res.headers.get(EGRESS_HEADER);
      if (egressTag) headers[EGRESS_HEADER] = egressTag;
      return new Response(res.body, { headers });
    }

    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const geminiEgressTag = res.headers.get(EGRESS_HEADER);

    const reader = res.body?.getReader();
    if (!reader) return new Response("Missing response body", { status: 500 });

    (async () => {
      let buffer = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() || "";

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith("data:")) continue;
            const dataStr = trimmed.replace(/^data:\s*/, "");

            if (dataStr === "[DONE]") {
              await writer.write(encoder.encode("data: [DONE]\n\n"));
              continue;
            }

            try {
              const chunkJson = JSON.parse(dataStr);
              const openAiSSE = formatGeminiSSEChunkToOpenAI(chunkJson, modelName);
              if (openAiSSE) {
                await writer.write(encoder.encode(openAiSSE));
              }
            } catch {}
          }
        }
        await writer.write(encoder.encode("data: [DONE]\n\n"));
        await writer.close();
      } catch (err) {
        console.error("Gemini streaming error:", err);
        try {
          await writer.abort(err);
        } catch {}
      }
    })();

    return new Response(readable, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        ...(geminiEgressTag ? { [EGRESS_HEADER]: geminiEgressTag } : {}),
      },
    });
  }

  // Strip only the executing provider prefix while preserving native namespaced IDs
  let targetModel = modelName;
  const acceptedPrefixes = [providerId, ...(provider?.alias ? [provider.alias] : []), ...(provider?.aliases || [])];
  const providerPrefix = acceptedPrefixes.find((p) => targetModel.startsWith(p + "/"));
  if (providerPrefix) {
    targetModel = targetModel.slice(providerPrefix.length + 1) || targetModel;
  }

  const baseProtocol =
    overrideProtocol || provider?.protocol || (provider?.authType === "anthropic" ? "anthropic" : "openai");
  const effectiveProtocol = resolveMultiEndpointProtocol(providerId, targetModel, baseProtocol);

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(provider?.headers || {}),
  };

  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }
  if (providerId === "openrouter") {
    headers["X-Title"] = "EdgeRouter";
  }

  applyHeaderHooks(provider?.headerHooks, headers, cred, providerId);

  // --- OpenAI Responses API Upstream (providers or models using the responses surface) ---
  if (effectiveProtocol === "openai-responses") {
    const respUrl =
      overrideBaseUrl ||
      provider?.responsesUrl ||
      provider?.baseUrl ||
      "";
    if (!respUrl) throw new Error(`Provider ${providerId} has no responsesUrl configured`);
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

  // --- Anthropic Messages API Upstream (glm, kimi, custom Anthropic-compatible providers) ---
  if (effectiveProtocol === "anthropic") {
    // /v1/messages upstreams can be keyed either way. Anthropic-native
    // providers (glm, kimi, custom) use `x-api-key`; anything authenticated
    // with a Bearer token uses the Authorization header.
    const hasOAuthCredential = Boolean(cred.accessToken);
    if (provider?.authType === "bearer" || hasOAuthCredential) {
      if (token) headers["Authorization"] = `Bearer ${token}`;
      delete headers["x-api-key"];
    } else {
      headers["x-api-key"] = token;
      delete headers["Authorization"];
    }
    if (!headers["anthropic-version"]) headers["anthropic-version"] = "2023-06-01";

    let rawBase = (overrideBaseUrl || provider?.messagesUrl || provider?.baseUrl || "").replace(/\/+$/, "");
    if (!rawBase) throw new Error(`Provider ${providerId} has no baseUrl configured`);
    let endpoint = rawBase.endsWith("/messages") ? rawBase : `${rawBase}/messages`;
    if (provider?.urlSuffix && !endpoint.includes("?")) {
      endpoint += provider.urlSuffix;
    }

    const anthropicBody = formatOpenAIToAnthropicRequest(request, targetModel);

    const upstreamRes = await proxiedFetch(endpoint, {
      method: "POST",
      headers: {
        ...headers,
        Accept: request.stream ? "text/event-stream" : "application/json",
      },
      body: JSON.stringify(anthropicBody),
      signal,
    }, proxyUrl, upstreamProxyUrl);

    if (!upstreamRes.ok) {
      const errText = await upstreamRes.text().catch(() => "");
      return new Response(errText || JSON.stringify({ error: { message: `Anthropic HTTP ${upstreamRes.status}` } }), {
        status: upstreamRes.status,
        headers: { "Content-Type": upstreamRes.headers.get("Content-Type") || "application/json" },
      });
    }

    if (!request.stream) {
      const json = await upstreamRes.json().catch(() => ({}));
      return new Response(JSON.stringify(formatAnthropicToOpenAIResponse(json, modelName)), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    return new Response(
      upstreamRes.body ? upstreamRes.body.pipeThrough(createAnthropicToOpenAITransformStream(modelName)) : null,
      {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        },
      }
    );
  }

  // --- Standard OpenAI-Compatible Upstream ---
  let rawBase = (overrideBaseUrl || provider?.baseUrl || "").replace(/\/+$/, "");
  if (!rawBase) {
    throw new Error(`Provider ${providerId} has no baseUrl configured`);
  }

  let endpoint = `${rawBase}/chat/completions`;
  if (rawBase.endsWith("/chat/completions")) {
    endpoint = rawBase;
  }

  const forceStream = Boolean(provider?.forceStream);
  const streamValue = forceStream ? true : (request.stream ?? false);

  // Fast path: forward the raw body with only the model rewritten, avoiding a
  // full JSON.stringify of a large payload. The caller only supplies rawBody
  // when nothing else in the body changed (no quirks / header hooks / forced
  // stream), so the serialized result is identical except for the model value.
  const canReuseRaw =
    rawBody != null &&
    !(provider?.quirks && Object.keys(provider.quirks).length > 0) &&
    !(provider?.headerHooks?.length) &&
    !forceStream;
  const rewritten = canReuseRaw ? rewriteRawModel(rawBody!, targetModel) : null;
  let serializedBody: string;
  if (rewritten != null) {
    serializedBody = rewritten;
  } else {
    const rawPayload: Record<string, unknown> = {
      ...request,
      model: targetModel,
      stream: streamValue,
      routing_strategy: undefined,
      output_style: undefined,
      enable_search: undefined,
      search_provider: undefined,
      fallbacks: undefined,
      compression: undefined,
    };
    serializedBody = JSON.stringify(applyBodyQuirks(rawPayload, provider?.quirks));
  }

  // No manual relay/proxy: the provider's egress setting decides (default
  // `gemini` → DO, everyone else → direct). The diagnostic headers are added
  // here because the answer below re-wraps the body with fresh headers.
  let upstreamResponse: Response;
  if (proxyUrl || upstreamProxyUrl) {
    upstreamResponse = await proxiedFetch(endpoint, {
      method: "POST",
      headers: {
        ...headers,
        Accept: streamValue ? "text/event-stream" : "application/json",
      },
      body: serializedBody,
      signal,
    }, proxyUrl, upstreamProxyUrl);
    upstreamResponse = tagEgressHeaders(upstreamResponse, "direct", providerId);
  } else {
    const routed = await egressFetchWithFallback(env, providerId, endpoint, {
      method: "POST",
      headers: {
        ...headers,
        Accept: streamValue ? "text/event-stream" : "application/json",
      },
      body: serializedBody,
      signal,
    }, undefined, egressSetting);
    upstreamResponse = tagEgressHeaders(routed.response, routed.egress, providerId);
  }

  if (!upstreamResponse.ok) {
    const errBody = await upstreamResponse.text().catch(() => "");
    return new Response(errBody, {
      status: upstreamResponse.status,
      headers: diagnosticHeaders(upstreamResponse),
    });
  }

  if (streamValue) {
    const sseRes = new Response(upstreamResponse.body, {
      status: upstreamResponse.status,
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        ...diagnosticHeaders(upstreamResponse),
      },
    });
    if (request.stream) return sseRes;
    return aggregateOpenAISseToJson(sseRes, modelName);
  }

  const respText = await upstreamResponse.text();
  if (provider?.quirks?.clineEnvelope) {
    try {
      const parsed = JSON.parse(respText);
      if (parsed && parsed.success === true && parsed.data && typeof parsed.data === "object") {
        return new Response(JSON.stringify(parsed.data), {
          status: upstreamResponse.status,
          headers: diagnosticHeaders(upstreamResponse),
        });
      }
    } catch {}
  }

  return new Response(respText, {
    status: upstreamResponse.status,
    headers: diagnosticHeaders(upstreamResponse),
  });
}
