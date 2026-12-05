import type { ChatCompletionChunk, ChatCompletionRequest, ChatCompletionResponse } from "@/types/openai";

/**
 * Executes a model via native Cloudflare Workers AI (env.AI).
 */
export async function executeCloudflareAI(
  request: ChatCompletionRequest,
  aiBinding: any,
  modelName: string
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

  const messages = request.messages.map((m) => ({
    role: m.role,
    content: typeof m.content === "string" ? m.content : JSON.stringify(m.content),
  }));

  const isStream = request.stream ?? false;

  try {
    if (isStream) {
      const streamRes = await aiBinding.run(cfModel, {
        messages,
        stream: true,
        max_tokens: request.max_tokens || 2048,
        temperature: request.temperature || 0.7,
      });

      const { readable, writable } = new TransformStream();
      const writer = writable.getWriter();
      const encoder = new TextEncoder();
      const decoder = new TextDecoder();

      (async () => {
        const reader = streamRes.getReader();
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
                const parsed = JSON.parse(dataStr);
                const deltaContent = parsed.response || "";

                const chunk: ChatCompletionChunk = {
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
                };

                await writer.write(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
              } catch {}
            }
          }

          await writer.write(encoder.encode("data: [DONE]\n\n"));
          await writer.close();
        } catch (e) {
          console.error("Cloudflare AI stream error:", e);
          try {
            await writer.abort(e);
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

    const aiOutput = await aiBinding.run(cfModel, {
      messages,
      stream: false,
      max_tokens: request.max_tokens || 2048,
      temperature: request.temperature || 0.7,
    });

    const textContent = aiOutput.response || "";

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
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 0,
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
