import type { ChatCompletionChunk, ChatCompletionRequest, ChatCompletionResponse } from "@/types/openai";
import type { EnvBindings } from "@/types/provider";
import { checkWorkersAiNeuronBudget, recordWorkersAiNeurons } from "@/routing/neuronGuard";

const TEXT_ENCODER = new TextEncoder();

function positiveInt(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function estimateTokensFromChars(charCount: number): number {
  if (charCount <= 0) return 0;
  return Math.max(1, Math.ceil(charCount / 4));
}

function estimateMessagesTokens(messages: Array<{ role: string; content: string }>): number {
  let chars = 0;
  for (const m of messages) {
    chars += (m.content?.length || 0) + (m.role?.length || 0) + 4;
  }
  return estimateTokensFromChars(chars);
}

/**
 * Executes a model via native Cloudflare Workers AI (env.AI).
 */
export async function executeCloudflareAI(
  request: ChatCompletionRequest,
  aiBinding: any,
  modelName: string,
  env?: EnvBindings,
): Promise<Response> {
  if (!aiBinding) {
    throw new Error("Cloudflare Workers AI binding (env.AI) is not configured on this Worker.");
  }

  // A bare id (`llama-3.3-70b-instruct-fp8-fast`) is a Workers AI model too.
  // Anything else is an unknown model, not a reason to silently bill another
  // one — callers must see which model they actually asked for.
  const rawModel = modelName.replace(/^cloudflare-ai\//, "");
  const cfModel = rawModel.startsWith("@cf/") ? rawModel : `@cf/meta/${rawModel}`;
  if (!/^@cf\/[a-z0-9-]+\/[A-Za-z0-9._:/-]+$/.test(cfModel)) {
    return new Response(
      JSON.stringify({
        error: {
          message: `Unknown Workers AI model '${modelName}'. Use an @cf/<publisher>/<model> id listed by /v1/models.`,
          type: "invalid_request_error",
          code: "unknown_model",
        },
      }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  }

  // Soft-cap chat at 8,000 Neurons/day so 2,000 Neurons remain reserved for
  // utility surfaces (`clef-omni`, moderation, rerank, embeddings).
  const budget = await checkWorkersAiNeuronBudget(env, "chat");
  if (!budget.allowed) {
    return new Response(
      JSON.stringify({
        error: {
          message: `Cloudflare Workers AI daily chat Neuron soft cap (${budget.limit}/${budget.dailyLimit}) reached; ${budget.reservedUtility} Neurons reserved for utility surfaces.`,
          type: "quota_exceeded",
          code: "quota_exceeded",
          neurons_used: Math.round(budget.used),
          neurons_limit: budget.limit,
        },
      }),
      { status: 429, headers: { "Content-Type": "application/json" } }
    );
  }

  const messages = request.messages.map((m) => ({
    role: m.role,
    content: typeof m.content === "string" ? m.content : JSON.stringify(m.content),
  }));
  const estimatedPromptTokens = estimateMessagesTokens(messages);

  const isStream = request.stream ?? false;
  const temperature = request.temperature ?? 0.7;
  const maxTokens = request.max_tokens ?? 2048;

  try {
    if (isStream) {
      const streamRes = await aiBinding.run(cfModel, {
        messages,
        stream: true,
        max_tokens: maxTokens,
        temperature,
      });

      const { readable, writable } = new TransformStream();
      const writer = writable.getWriter();
      const decoder = new TextDecoder();

      (async () => {
        const reader = streamRes.getReader();
        let buffer = "";
        let sentDone = false;
        let streamedChars = 0;

        const processLine = async (rawLine: string) => {
          const trimmed = rawLine.trim();
          if (!trimmed.startsWith("data:")) return;
          const dataStr = trimmed.replace(/^data:\s*/, "");

          if (dataStr === "[DONE]") {
            if (!sentDone) {
              sentDone = true;
              await writer.write(TEXT_ENCODER.encode("data: [DONE]\n\n"));
            }
            return;
          }

          try {
            const parsed = JSON.parse(dataStr);
            const deltaContent = parsed.response || "";
            streamedChars += deltaContent.length;

            const chunk: ChatCompletionChunk & { usage?: unknown } = {
              id: `chatcmpl-${Math.random().toString(36).substring(2, 12)}`,
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model: modelName,
              choices: [
                {
                  index: 0,
                  delta: { content: deltaContent },
                  finish_reason: null,
                },
              ],
              ...(parsed.usage ? { usage: parsed.usage } : {}),
            };

            await writer.write(TEXT_ENCODER.encode(`data: ${JSON.stringify(chunk)}\n\n`));
          } catch {}
        };

        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() || "";

            for (const line of lines) {
              await processLine(line);
            }
          }

          const tail = buffer + decoder.decode();
          if (tail.trim()) {
            for (const line of tail.split("\n")) {
              await processLine(line);
            }
          }

          if (!sentDone) {
            sentDone = true;
            await writer.write(TEXT_ENCODER.encode("data: [DONE]\n\n"));
          }
          await writer.close();
        } catch (e) {
          console.error("Cloudflare AI stream error:", e);
          try {
            await writer.abort(e);
          } catch {}
        } finally {
          const recordPromise = recordWorkersAiNeurons(env, cfModel, {
            promptTokens: estimatedPromptTokens,
            completionTokens: estimateTokensFromChars(streamedChars),
            surface: "chat",
          }).catch(() => {});
          if (env?.ctx && typeof env.ctx.waitUntil === "function") {
            env.ctx.waitUntil(recordPromise);
          }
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

    const aiOutput = await aiBinding.run(cfModel, {
      messages,
      stream: false,
      max_tokens: maxTokens,
      temperature,
    });

    const textContent = typeof aiOutput?.response === "string" ? aiOutput.response : "";
    const rawUsage = aiOutput?.usage;
    const promptTokens =
      positiveInt(rawUsage?.prompt_tokens ?? rawUsage?.input_tokens) || estimatedPromptTokens;
    const completionTokens =
      positiveInt(rawUsage?.completion_tokens ?? rawUsage?.output_tokens) ||
      estimateTokensFromChars(textContent.length);
    const totalTokens = positiveInt(rawUsage?.total_tokens) || promptTokens + completionTokens;

    const recordPromise = recordWorkersAiNeurons(env, cfModel, {
      promptTokens,
      completionTokens,
      surface: "chat",
    }).catch(() => {});
    if (env?.ctx && typeof env.ctx.waitUntil === "function") {
      env.ctx.waitUntil(recordPromise);
    } else {
      await recordPromise;
    }

    const responseObj: ChatCompletionResponse = {
      id: `chatcmpl-${Math.random().toString(36).substring(2, 12)}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: modelName,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: textContent,
          },
          finish_reason: "stop",
        },
      ],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: totalTokens,
      },
    };

    return new Response(JSON.stringify(responseObj), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (error: any) {
    const detail = String(error?.message || error);
    // The binding reports a retired id as a plain AiError; callers should not
    // have to read binding internals to learn the model is gone.
    const removed = /no such model|not found|deprecated|unknown model|does not exist/i.test(detail);
    return new Response(
      JSON.stringify({
        error: {
          message: `Workers AI error (${cfModel}): ${detail}`,
          type: "workers_ai_error",
          ...(removed
            ? {
                code: "model_unavailable",
                hint: "This Workers AI model was removed or is no longer served; pick another id from /v1/models.",
              }
            : {}),
        },
      }),
      { status: removed ? 404 : 500, headers: { "Content-Type": "application/json" } }
    );
  }
}
