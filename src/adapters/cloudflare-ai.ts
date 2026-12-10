// Native Cloudflare Workers AI binding (env.AI) chat adapter with Neuron budget accounting.

import type { ChatCompletionChunk, ChatCompletionRequest, ChatCompletionResponse } from "@/types/openai";
import type { EnvBindings } from "@/types/provider";
import { checkWorkersAiNeuronBudget, recordWorkersAiNeurons } from "@/routing/neuronGuard";
import {
  createSseDataTransformStream,
  encodeSseData,
  randomShortId,
  SSE_RESPONSE_HEADERS,
} from "./sseStream";

const CF_PREFIX_RE = /^cloudflare-ai\//;
const VALID_CF_MODEL_RE = /^@cf\/[a-z0-9-]+\/[A-Za-z0-9._:/-]+$/;
const RETIRED_MODEL_RE = /no such model|not found|deprecated|unknown model|does not exist/i;

function toPositiveInt(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function approxTokens(chars: number): number {
  return chars > 0 ? Math.max(1, Math.ceil(chars / 4)) : 0;
}

function estimatePromptTokens(messages: readonly { role: string; content: string }[]): number {
  let totalChars = 0;
  for (let i = 0; i < messages.length; i++) {
    totalChars += messages[i].content.length + messages[i].role.length + 4;
  }
  return approxTokens(totalChars);
}

function dispatchNeuronRecord(
  env: EnvBindings | undefined,
  cfModel: string,
  promptTokens: number,
  completionTokens: number,
  awaitWhenNoCtx: boolean,
): Promise<void> {
  const task = recordWorkersAiNeurons(env, cfModel, {
    promptTokens,
    completionTokens,
    surface: "chat",
  }).then(
    () => {},
    () => {},
  );

  if (env?.ctx && typeof env.ctx.waitUntil === "function") {
    env.ctx.waitUntil(task);
    return Promise.resolve();
  }
  return awaitWhenNoCtx ? task : Promise.resolve();
}

export async function executeCloudflareAI(
  request: ChatCompletionRequest,
  aiBinding: any,
  modelName: string,
  env?: EnvBindings,
): Promise<Response> {
  if (!aiBinding) {
    throw new Error("Cloudflare Workers AI binding (env.AI) is not configured on this Worker.");
  }

  const stripped = modelName.replace(CF_PREFIX_RE, "");
  const cfModel = stripped.startsWith("@cf/") ? stripped : `@cf/meta/${stripped}`;
  if (!VALID_CF_MODEL_RE.test(cfModel)) {
    return Response.json(
      {
        error: {
          message: `Unknown Workers AI model '${modelName}'. Use an @cf/<publisher>/<model> id listed by /v1/models.`,
          type: "invalid_request_error",
          code: "unknown_model",
        },
      },
      { status: 400 },
    );
  }

  const budget = await checkWorkersAiNeuronBudget(env, "chat");
  if (!budget.allowed) {
    return Response.json(
      {
        error: {
          message: `Cloudflare Workers AI daily chat Neuron soft cap (${budget.limit}/${budget.dailyLimit}) reached; ${budget.reservedUtility} Neurons reserved for utility surfaces.`,
          type: "quota_exceeded",
          code: "quota_exceeded",
          neurons_used: Math.round(budget.used),
          neurons_limit: budget.limit,
        },
      },
      { status: 429 },
    );
  }

  const messages = request.messages.map((m) => ({
    role: m.role,
    content: typeof m.content === "string" ? m.content : JSON.stringify(m.content),
  }));
  const estimatedPrompt = estimatePromptTokens(messages);
  const streaming = Boolean(request.stream);
  const temperature = request.temperature ?? 0.7;
  const maxTokens = request.max_tokens ?? 2048;

  try {
    if (streaming) {
      const upstreamStream = (await aiBinding.run(cfModel, {
        messages,
        stream: true,
        max_tokens: maxTokens,
        temperature,
      })) as ReadableStream<Uint8Array>;

      let streamedChars = 0;
      const transform = createSseDataTransformStream({
        onData(payload, emit) {
          try {
            const parsed = JSON.parse(payload);
            const deltaText = typeof parsed?.response === "string" ? parsed.response : "";
            streamedChars += deltaText.length;

            const chunk: ChatCompletionChunk & { usage?: unknown } = {
              id: randomShortId("chatcmpl-"),
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model: modelName,
              choices: [{ index: 0, delta: { content: deltaText }, finish_reason: null }],
              ...(parsed?.usage ? { usage: parsed.usage } : {}),
            };
            emit(encodeSseData(JSON.stringify(chunk)));
          } catch {
            // Skip non-JSON SSE control frames
          }
        },
        onFinalize() {
          void dispatchNeuronRecord(env, cfModel, estimatedPrompt, approxTokens(streamedChars), false);
        },
      });

      return new Response(upstreamStream.pipeThrough(transform), {
        headers: { ...SSE_RESPONSE_HEADERS },
      });
    }

    const aiOutput = await aiBinding.run(cfModel, {
      messages,
      stream: false,
      max_tokens: maxTokens,
      temperature,
    });

    const content = typeof aiOutput?.response === "string" ? aiOutput.response : "";
    const rawUsage = aiOutput?.usage;
    const promptTokens =
      toPositiveInt(rawUsage?.prompt_tokens ?? rawUsage?.input_tokens) || estimatedPrompt;
    const completionTokens =
      toPositiveInt(rawUsage?.completion_tokens ?? rawUsage?.output_tokens) ||
      approxTokens(content.length);
    const totalTokens = toPositiveInt(rawUsage?.total_tokens) || promptTokens + completionTokens;

    await dispatchNeuronRecord(env, cfModel, promptTokens, completionTokens, true);

    const completion: ChatCompletionResponse = {
      id: randomShortId("chatcmpl-"),
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: modelName,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content },
          finish_reason: "stop",
        },
      ],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: totalTokens,
      },
    };

    return Response.json(completion);
  } catch (error: any) {
    const detail = String(error?.message || error);
    const unavailable = RETIRED_MODEL_RE.test(detail);
    return Response.json(
      {
        error: {
          message: `Workers AI error (${cfModel}): ${detail}`,
          type: "workers_ai_error",
          ...(unavailable
            ? {
                code: "model_unavailable",
                hint: "This Workers AI model was removed or is no longer served; pick another id from /v1/models.",
              }
            : {}),
        },
      },
      { status: unavailable ? 404 : 500 },
    );
  }
}
