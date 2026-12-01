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
  if (prov?.modelProtocols?.[modelName]) {
    return prov.modelProtocols[modelName];
  }
  if (providerId === "opencode-go" || providerId === "opencode-zen") {
    const lower = modelName.toLowerCase();
    if (lower.startsWith("claude-")) return "anthropic";
    if (
      lower.startsWith("gpt-5") ||
      lower.startsWith("gpt-6") ||
      lower.startsWith("grok-") ||
      lower.startsWith("muse-spark")
    ) {
      return "openai-responses";
    }
    if (providerId === "opencode-zen" && (lower.startsWith("qwen3.5-plus") || lower.startsWith("qwen3.6-plus") || lower === "union-alpha")) {
      return "anthropic";
    }
  }
  return defaultProtocol;
}

export function applyHeaderHooks(
  hooks: string[] | undefined,
  headers: Record<string, string>,
  cred: ReturnType<typeof parseCredentialPayload>,
  providerId: string
): void {
  if (!hooks || hooks.length === 0) return;
  for (const hook of hooks) {
    if (hook === "clineHeaders") {
      const tok = cred.token;
      const isJwt = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/.test(tok);
      const authTok = tok.toLowerCase().startsWith("workos:") ? tok : isJwt ? `workos:${tok}` : tok;
      if (authTok) headers["Authorization"] = `Bearer ${authTok}`;
      headers["HTTP-Referer"] = "https://cline.bot";
      headers["X-Title"] = "Cline";
      headers["User-Agent"] = "EdgeRouter/1.0.0";
      headers["X-CLIENT-TYPE"] = "edgerouter";
      headers["X-CLIENT-VERSION"] = "1.0.0";
      headers["X-CORE-VERSION"] = "1.0.0";
      headers["X-IS-MULTIROOT"] = "false";
    } else if (hook === "kilocodeOrg") {
      if (cred.orgId) headers["X-Kilocode-OrganizationID"] = cred.orgId;
    } else if (hook === "codebuddyHeaders") {
      const reqId = crypto.randomUUID();
      headers["X-Request-ID"] = reqId;
      headers["X-Conversation-ID"] = crypto.randomUUID();
      headers["X-Conversation-Request-ID"] = reqId;
      headers["X-Conversation-Message-ID"] = reqId;
    } else if (hook === "kimiHeaders") {
      headers["X-Msh-Platform"] = "kimi_cli";
      headers["X-Msh-Version"] = "1.12.0";
      headers["X-Msh-Device-Name"] = "edgerouter";
      headers["X-Msh-Device-Model"] = "cloudflare-worker";
      headers["X-Msh-Device-Id"] = cred.deviceId || "edgerouter-worker";
    } else if (hook === "minimaxHeaders") {
      headers["x-api-key"] = "sk-xxx";
      headers["X-Mavis-Timezone-Offset"] = "0";
      headers["X-Mavis-Session-Id"] = crypto.randomUUID();
    } else if (hook === "museHeaders") {
      if (cred.token.startsWith("LLM|")) {
        headers["x-api-version"] = "1.0.0";
      }
    }
  }
  if (providerId === "codex" && cred.chatgptAccountId) {
    headers["ChatGPT-Account-ID"] = cred.chatgptAccountId;
    headers["originator"] = "codex_cli_rs";
    headers["session_id"] = crypto.randomUUID();
  }
}

function applyBodyQuirks(
  providerId: string,
  body: Record<string, unknown>,
  quirks: NonNullable<ReturnType<typeof getProviderConfig>>["quirks"],
  headerHooks?: string[]
): Record<string, unknown> {
  // Most providers need no body rewrite at all: avoid the extra object copy.
  if (!quirks && !headerHooks?.length) return body;
  const out = { ...body };
  if (quirks?.dropClientMetadata) {
    delete out.client_metadata;
  }
  if (headerHooks?.includes("nousAttribution")) {
    const tags = Array.isArray(out.tags) ? [...out.tags] : [];
    for (const tag of ["product=edgerouter", "client=edgerouter", "user=edgerouter"]) {
      const prefix = tag.slice(0, tag.indexOf("=") + 1);
      if (!tags.some((t) => typeof t === "string" && t.startsWith(prefix))) tags.push(tag);
    }
    out.tags = tags;
  }
  if (quirks?.mergeSystem && typeof out.system === "string" && Array.isArray(out.messages)) {
    const sysText = out.system.trim();
    if (sysText) {
      out.messages = [{ role: "system", content: sysText }, ...out.messages];
    }
    delete out.system;
  }
  if (quirks?.stripReasoningContent && Array.isArray(out.messages)) {
    out.messages = out.messages.map((m: any) => {
      if (m?.role === "assistant" && typeof m.reasoning_content === "string" && m.reasoning_content.length > 8) {
        const { reasoning_content: _rc, ...rest } = m;
        return rest;
      }
      return m;
    });
  }
  if (providerId === "codebuddy-cn" || providerId === "codebuddy-intl") {
    if (out.reasoning_effort === "none") delete out.reasoning_effort;
    else if (out.reasoning_effort) out.reasoning_summary = "auto";
  }
  return out;
}

/**
 * Executes requests against OpenAI-compatible, Anthropic-compatible, Responses API, or Google Gemini REST providers.
 */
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
  env?: EnvBindings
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

    const res = await (() => {
      const init: RequestInit = {
        method: "POST",
        headers: useOpenAICompat
          ? { "Content-Type": "application/json", Authorization: `Bearer ${token}` }
          : { "Content-Type": "application/json" },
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
      // No manual relay/proxy -> use the dedicated US-egress Worker when bound.
      if (!proxyUrl && !upstreamProxyUrl && env?.GEMINI_EGRESS) {
        return env.GEMINI_EGRESS.fetch(url, init);
      }
      return proxiedFetch(url, init, proxyUrl, upstreamProxyUrl);
    })();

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
      return new Response(JSON.stringify(openAiJson), {
        headers: { "Content-Type": "application/json" },
      });
    }

    if (useOpenAICompat) {
      return new Response(res.body, {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        },
      });
    }

    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();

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

  // --- OpenAI Responses API Upstream (codex, grok-cli, perplexity-agent, opencode-go/zen responses models) ---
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
      includeTemperature: providerId !== "codex",
      includeMaxOutputTokens: providerId !== "codex",
      signal,
      proxyUrl,
      upstreamProxyUrl,
    });
  }

  // --- Anthropic Messages API Upstream (anthropic, claude, glm, kimi, minimax*, alitp-intl, custom anthropic) ---
  if (effectiveProtocol === "anthropic") {
    const isClaudeOAuth = providerId === "claude" && token.includes("sk-ant-oat");
    const isBearerAnthropic =
      isClaudeOAuth ||
      providerId === "minimax-code" ||
      providerId === "minimax-code-global" ||
      providerId === "alitp-intl" ||
      providerId === "opencode-go" ||
      providerId === "opencode-zen" ||
      providerId === "opendesign-go" ||
      providerId === "deeprelay";

    if (isBearerAnthropic) {
      if (token) headers["Authorization"] = `Bearer ${token}`;
      if (providerId !== "minimax-code" && providerId !== "minimax-code-global") {
        delete headers["x-api-key"];
      }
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

    const anthropicBody = formatOpenAIToAnthropicRequest(request, targetModel, {
      includeClaudeCodePrompt: isClaudeOAuth,
      dropOutputConfig: providerId === "minimax" || providerId === "minimax-cn",
    });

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
  if (providerId === "xiaomi-tokenplan" && cred.region && !overrideBaseUrl) {
    rawBase = `https://token-plan-${cred.region}.xiaomimimo.com/v1/chat/completions`;
  }
  if (!rawBase) {
    throw new Error(`Provider ${providerId} has no baseUrl configured`);
  }

  let endpoint = `${rawBase}/chat/completions`;
  if (providerId === "azure") {
    const apiVersion = "2024-02-15-preview";
    endpoint = `${rawBase}/openai/deployments/${targetModel}/chat/completions?api-version=${apiVersion}`;
    headers["api-key"] = token;
    delete headers["Authorization"];
  } else if (rawBase.endsWith("/chat/completions")) {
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
    serializedBody = JSON.stringify(applyBodyQuirks(providerId, rawPayload, provider?.quirks, provider?.headerHooks));
  }

  const upstreamResponse = await proxiedFetch(endpoint, {
    method: "POST",
    headers: {
      ...headers,
      Accept: streamValue ? "text/event-stream" : "application/json",
    },
    body: serializedBody,
    signal,
  }, proxyUrl, upstreamProxyUrl);

  if (!upstreamResponse.ok) {
    const errBody = await upstreamResponse.text().catch(() => "");
    return new Response(errBody, {
      status: upstreamResponse.status,
      headers: {
        "Content-Type": upstreamResponse.headers.get("Content-Type") || "application/json",
      },
    });
  }

  if (streamValue) {
    const sseRes = new Response(upstreamResponse.body, {
      status: upstreamResponse.status,
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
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
          headers: { "Content-Type": "application/json" },
        });
      }
    } catch {}
  }

  return new Response(respText, {
    status: upstreamResponse.status,
    headers: {
      "Content-Type": upstreamResponse.headers.get("Content-Type") || "application/json",
    },
  });
}
