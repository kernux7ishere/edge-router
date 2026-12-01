import { ANTIGRAVITY_PUBLIC_CONFIG } from "@/config/constants";
import { antigravityFetch, type AntigravityEgress } from "@/config/antigravityEgress";
import { buildAntigravityFingerprint } from "./antigravityFingerprint";
import { formatGeminiSSEChunkToOpenAI, formatGeminiToOpenAI, formatOpenAIToGemini } from "./gemini";
import type { ChatCompletionRequest } from "@/types/openai";

/**
 * Executes requests against the Antigravity upstream API (Google Cloud Code Assist v1internal).
 */
export async function executeAntigravityRequest(
  request: ChatCompletionRequest,
  accessToken: string,
  projectId: string,
  modelName: string,
  overrideBaseUrl?: string,
  signal?: AbortSignal,
  egress?: AntigravityEgress
): Promise<Response> {
  const geminiPayload = formatOpenAIToGemini(request);
  const upstreamModel = normalizeAntigravityModel(modelName);

  const generationConfig = (geminiPayload.generationConfig || {}) as Record<string, unknown>;
  if (generationConfig.topK === undefined) generationConfig.topK = 40;
  if (generationConfig.topP === undefined || generationConfig.topP === 0.95) generationConfig.topP = 1.0;

  const isHydrogenSonar =
    upstreamModel === "gemini-4-hydrogen-sonar" ||
    upstreamModel === "MODEL_PLACEHOLDER_M578";
  const isHydrogenEffort =
    !isHydrogenSonar && upstreamModel.startsWith("gemini-4-hydrogen");

  if (isHydrogenSonar) {
    const effort = typeof request.reasoning_effort === "string" ? request.reasoning_effort.trim().toLowerCase() : "";
    let budget = effort === "high" ? 1024 : effort === "medium" ? 256 : 32;
    const reqMax = Math.min(65536, Number(generationConfig.maxOutputTokens ?? 0));
    if (reqMax >= 128) {
      generationConfig.maxOutputTokens = reqMax;
      budget = Math.max(32, Math.min(budget, Math.floor(reqMax / 2)));
    } else {
      budget = 32;
      generationConfig.maxOutputTokens = Math.max(128, 32 + Math.max(64, reqMax));
    }
    generationConfig.thinkingConfig = { thinkingBudget: budget };
    geminiPayload.labels = {
      used_claude: "false",
      used_claude_conservative: "false",
      used_non_gemini_model: "false",
      model_enum: "MODEL_PLACEHOLDER_M578",
    };
  } else if (isHydrogenEffort) {
    const reqMax = Number(generationConfig.maxOutputTokens ?? 0);
    if (reqMax > 0) {
      const capped = Math.min(262144, reqMax);
      if (capped < 256) {
        generationConfig.maxOutputTokens = Math.max(256, 32 + Math.max(64, capped));
        generationConfig.thinkingConfig = { thinkingBudget: 32 };
      } else {
        generationConfig.maxOutputTokens = capped;
      }
    }
    if (generationConfig.thinkingConfig && typeof generationConfig.thinkingConfig === "object") {
      delete (generationConfig.thinkingConfig as Record<string, unknown>).thinkingLevel;
    }
  }

  geminiPayload.generationConfig = generationConfig;

  const fingerprint = await buildAntigravityFingerprint({
    payload: geminiPayload,
    projectId,
    model: upstreamModel,
  });

  const isStream = request.stream ?? false;
  const runtimeBaseUrl = (overrideBaseUrl || ANTIGRAVITY_PUBLIC_CONFIG.runtimeBaseUrl).replace(/\/+$/, "");
  const endpoint = isStream
    ? runtimeBaseUrl + ANTIGRAVITY_PUBLIC_CONFIG.streamGenerateContentPath
    : runtimeBaseUrl + ANTIGRAVITY_PUBLIC_CONFIG.generateContentPath;

  const envelope: Record<string, unknown> = {
    model: upstreamModel,
    userAgent: fingerprint.userAgent,
    requestId: fingerprint.requestId,
    request: fingerprint.payload,
  };
  if (projectId) envelope.project = projectId;

  const init: RequestInit = {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      Accept: isStream ? "text/event-stream" : "application/json",
      "User-Agent": ANTIGRAVITY_PUBLIC_CONFIG.userAgent,
    },
    body: JSON.stringify(envelope),
    signal,
  };

  const upstreamRes = egress
    ? await antigravityFetch(endpoint, init, egress)
    : await fetch(endpoint, init);

  if (!upstreamRes.ok) {
    const errText = await upstreamRes.text();
    return new Response(
      JSON.stringify({
        error: {
          message: `Antigravity Upstream Error (${upstreamRes.status}): ${errText}`,
          type: "upstream_error",
          status: upstreamRes.status,
        },
      }),
      { status: upstreamRes.status, headers: { "Content-Type": "application/json" } }
    );
  }

  if (!isStream) {
    const rawData = (await upstreamRes.json()) as any;
    const contentData = rawData.response || rawData;
    const openAIRes = formatGeminiToOpenAI(contentData, modelName);
    return new Response(JSON.stringify(openAIRes), {
      headers: { "Content-Type": "application/json" },
    });
  }

  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  const reader = upstreamRes.body?.getReader();
  if (!reader) {
    return new Response("Missing upstream response body", { status: 500 });
  }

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
          if (!trimmed || trimmed.startsWith(":") || !trimmed.startsWith("data:")) continue;

          const dataStr = trimmed.replace(/^data:\s*/, "");
          if (dataStr === "[DONE]") {
            await writer.write(encoder.encode("data: [DONE]\n\n"));
            continue;
          }

          try {
            const parsed = JSON.parse(dataStr);
            const chunkCandidate = parsed.response || parsed;
            const openAiSSE = formatGeminiSSEChunkToOpenAI(chunkCandidate, modelName);
            if (openAiSSE) {
              await writer.write(encoder.encode(openAiSSE));
            }
          } catch {}
        }
      }

      await writer.write(encoder.encode("data: [DONE]\n\n"));
      await writer.close();
    } catch (err) {
      console.error("Antigravity streaming error:", err);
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

export function normalizeAntigravityModel(modelName: string): string {
  const clean = (modelName || "")
    .replace(/^agy\//, "")
    .replace(/^antigravity\//, "")
    .trim();

  if (clean === "gemini-4-hydrogen") return "gemini-4-hydrogen-high";
  return clean;
}
