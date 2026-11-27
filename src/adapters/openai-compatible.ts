import { getProviderConfig } from "@/config/providers";
import { GEMINI_OPENAI_COMPAT_BASE_URL, resolveGeminiSurface } from "@/config/providerAliases";
import { formatGeminiSSEChunkToOpenAI, formatGeminiToOpenAI, formatOpenAIToGemini } from "./gemini";
import { buildGeminiThinkingConfig, geminiCompatReasoningEffort } from "./geminiThinking";
import type { ChatCompletionRequest } from "@/types/openai";

/**
 * Executes requests against any OpenAI-compatible, Anthropic-compatible, or Google Gemini REST provider.
 */
export async function executeOpenAICompatible(
  request: ChatCompletionRequest,
  providerId: string,
  apiKey: string,
  modelName: string,
  overrideBaseUrl?: string,
  overrideProtocol?: string,
  signal?: AbortSignal
): Promise<Response> {
  const provider = getProviderConfig(providerId);
  if (!provider && !overrideBaseUrl) {
    throw new Error(`Unknown provider with no baseUrl configured: ${providerId}`);
  }

  // --- Special Case: Google Gemini REST API ---
  if (providerId === "gemini") {
    const isStream = request.stream ?? false;
    const cleanModel = modelName.replace("gemini/", "");
    const nativeBase = (
      overrideBaseUrl ||
      provider?.baseUrl ||
      "https://generativelanguage.googleapis.com/v1beta"
    ).replace(/\/+$/, "");

    const surface = resolveGeminiSurface(nativeBase, apiKey);
    const useOpenAICompat = surface === "openai";
    const base = useOpenAICompat ? GEMINI_OPENAI_COMPAT_BASE_URL : nativeBase;

    const url = useOpenAICompat
      ? `${base}/chat/completions`
      : isStream
        ? `${base}/models/${cleanModel}:streamGenerateContent?alt=sse&key=${encodeURIComponent(apiKey)}`
        : `${base}/models/${cleanModel}:generateContent?key=${encodeURIComponent(apiKey)}`;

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

    const res = await fetch(url, {
      method: "POST",
      headers: useOpenAICompat
        ? { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` }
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
    });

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

  // --- Standard OpenAI / Anthropic-Compatible Providers ---
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };

  if (apiKey) {
    headers["Authorization"] = `Bearer ${apiKey}`;
  }

  if (providerId === "openrouter") {
    headers["X-Title"] = "EdgeRouter";
  }

  const effectiveProtocol =
    overrideProtocol || (provider as any)?.protocol || (provider as any)?.authType || "bearer";
  const isAnthropicProtocol = effectiveProtocol === "anthropic";
  if (isAnthropicProtocol) {
    headers["x-api-key"] = apiKey;
    headers["anthropic-version"] = "2023-06-01";
    delete headers["Authorization"];
  }

  // Strip only the executing provider prefix while preserving native namespaced IDs
  // (e.g. Groq "openai/gpt-oss-20b", Nvidia "meta/llama...", OpenRouter "deepseek/deepseek-v4.1-flash").
  let targetModel = modelName;
  const acceptedPrefixes = providerId === "antigravity" ? ["antigravity", "agy"] : [providerId];
  const providerPrefix = acceptedPrefixes.find((p) => targetModel.startsWith(p + "/"));
  if (providerPrefix) {
    targetModel = targetModel.slice(providerPrefix.length + 1) || targetModel;
  }

  const rawBase = (overrideBaseUrl || provider?.baseUrl || "").replace(/\/+$/, "");
  let endpoint = `${rawBase}/chat/completions`;
  if (!rawBase) {
    throw new Error(`Provider ${providerId} has no baseUrl configured`);
  }
  if (providerId === "azure") {
    const apiVersion = "2024-02-15-preview";
    endpoint = `${rawBase}/openai/deployments/${targetModel}/chat/completions?api-version=${apiVersion}`;
    headers["api-key"] = apiKey;
    delete headers["Authorization"];
  } else if (rawBase.endsWith("/chat/completions")) {
    endpoint = rawBase;
  }

  const bodyPayload = {
    ...request,
    model: targetModel,
    routing_strategy: undefined,
    output_style: undefined,
    enable_search: undefined,
    search_provider: undefined,
    fallbacks: undefined,
    compression: undefined,
  };

  const upstreamResponse = await fetch(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(bodyPayload),
    signal,
  });

  if (request.stream && upstreamResponse.ok) {
    return new Response(upstreamResponse.body, {
      status: upstreamResponse.status,
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    });
  }

  const respBody = await upstreamResponse.text();
  return new Response(respBody, {
    status: upstreamResponse.status,
    headers: {
      "Content-Type": upstreamResponse.headers.get("Content-Type") || "application/json",
    },
  });
}
