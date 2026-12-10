// Antigravity (Google Cloud Code Assist v1internal) chat adapter.

import { ANTIGRAVITY_PUBLIC_CONFIG } from "@/config/constants";
import { antigravityFetch, type AntigravityEgress } from "@/config/antigravityEgress";
import { stripTrailingSlashes } from "@/config/providerAliases";
import { buildAntigravityFingerprint } from "./antigravityFingerprint";
import {
  createGeminiToOpenAISseStream,
  formatGeminiToOpenAI,
  formatOpenAIToGemini,
} from "./gemini";
import { SSE_RESPONSE_HEADERS } from "./sseStream";
import type { ChatCompletionRequest } from "@/types/openai";

const AGY_PREFIX_RE = /^(?:agy|antigravity)\//;

const SONAR_EFFORT_BUDGETS: Readonly<Record<string, number>> = {
  high: 1024,
  medium: 256,
};

function applyHydrogenOverrides(
  upstreamModel: string,
  request: ChatCompletionRequest,
  payload: Record<string, unknown>,
  genCfg: Record<string, unknown>,
): void {
  const isSonar =
    upstreamModel === "gemini-4-hydrogen-sonar" || upstreamModel === "MODEL_PLACEHOLDER_M578";

  if (isSonar) {
    const effort =
      typeof request.reasoning_effort === "string" ? request.reasoning_effort.trim().toLowerCase() : "";
    let budget = SONAR_EFFORT_BUDGETS[effort] ?? 32;
    const requestedMax = Math.min(65536, Number(genCfg.maxOutputTokens ?? 0));

    if (requestedMax >= 128) {
      genCfg.maxOutputTokens = requestedMax;
      budget = Math.max(32, Math.min(budget, Math.floor(requestedMax / 2)));
    } else {
      budget = 32;
      genCfg.maxOutputTokens = Math.max(128, 32 + Math.max(64, requestedMax));
    }

    genCfg.thinkingConfig = { thinkingBudget: budget };
    payload.labels = {
      used_claude: "false",
      used_claude_conservative: "false",
      used_non_gemini_model: "false",
      model_enum: "MODEL_PLACEHOLDER_M578",
    };
    return;
  }

  if (!upstreamModel.startsWith("gemini-4-hydrogen")) return;

  const requestedMax = Number(genCfg.maxOutputTokens ?? 0);
  if (requestedMax > 0) {
    const capped = Math.min(262144, requestedMax);
    if (capped < 256) {
      genCfg.maxOutputTokens = Math.max(256, 32 + Math.max(64, capped));
      genCfg.thinkingConfig = { thinkingBudget: 32 };
    } else {
      genCfg.maxOutputTokens = capped;
    }
  }
  if (genCfg.thinkingConfig && typeof genCfg.thinkingConfig === "object") {
    delete (genCfg.thinkingConfig as Record<string, unknown>).thinkingLevel;
  }
}

export async function executeAntigravityRequest(
  request: ChatCompletionRequest,
  accessToken: string,
  projectId: string,
  modelName: string,
  overrideBaseUrl?: string,
  signal?: AbortSignal,
  egress?: AntigravityEgress,
): Promise<Response> {
  const upstreamModel = normalizeAntigravityModel(modelName);
  const geminiPayload = formatOpenAIToGemini(request);
  const genCfg = (geminiPayload.generationConfig ?? {}) as Record<string, unknown>;

  if (genCfg.topK === undefined) genCfg.topK = 40;
  if (genCfg.topP === undefined || genCfg.topP === 0.95) genCfg.topP = 1.0;

  applyHydrogenOverrides(upstreamModel, request, geminiPayload, genCfg);
  geminiPayload.generationConfig = genCfg;

  const fingerprint = await buildAntigravityFingerprint({
    payload: geminiPayload,
    projectId,
    model: upstreamModel,
  });

  const streaming = Boolean(request.stream);
  const baseUrl = stripTrailingSlashes(overrideBaseUrl || ANTIGRAVITY_PUBLIC_CONFIG.runtimeBaseUrl);
  const endpoint =
    baseUrl +
    (streaming
      ? ANTIGRAVITY_PUBLIC_CONFIG.streamGenerateContentPath
      : ANTIGRAVITY_PUBLIC_CONFIG.generateContentPath);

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
      Accept: streaming ? "text/event-stream" : "application/json",
      "User-Agent": ANTIGRAVITY_PUBLIC_CONFIG.userAgent,
    },
    body: JSON.stringify(envelope),
    signal,
  };

  const upstreamRes = egress ? await antigravityFetch(endpoint, init, egress) : await fetch(endpoint, init);

  if (!upstreamRes.ok) {
    const errText = await upstreamRes.text();
    return Response.json(
      {
        error: {
          message: `Antigravity Upstream Error (${upstreamRes.status}): ${errText}`,
          type: "upstream_error",
          status: upstreamRes.status,
        },
      },
      { status: upstreamRes.status },
    );
  }

  if (!streaming) {
    const raw = (await upstreamRes.json()) as Record<string, unknown>;
    const normalized = formatGeminiToOpenAI(raw.response ?? raw, modelName);
    return Response.json(normalized);
  }

  if (!upstreamRes.body) {
    return new Response("Missing upstream response body", { status: 500 });
  }

  return new Response(
    upstreamRes.body.pipeThrough(createGeminiToOpenAISseStream(modelName, true)),
    { headers: { ...SSE_RESPONSE_HEADERS } },
  );
}

export function normalizeAntigravityModel(modelName: string): string {
  const slug = (modelName || "").replace(AGY_PREFIX_RE, "").trim();
  return slug === "gemini-4-hydrogen" ? "gemini-4-hydrogen-high" : slug;
}
