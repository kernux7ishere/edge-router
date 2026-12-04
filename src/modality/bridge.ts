import { getAdminConfig } from "@/admin/store";
import { executeOpenAICompatible } from "@/adapters/openai-compatible";
import { selectActiveCredential } from "@/routing/keyPool";
import type { ChatCompletionRequest, ChatMessage, ChatMessageContentPart } from "@/types/openai";
import type { EnvBindings } from "@/types/provider";

/**
 * Detects image parts when targeting a text-only model and transcribes them
 * via Gemini Flash before forwarding the prompt.
 */
export async function applyModalityBridge(
  request: ChatCompletionRequest,
  env: EnvBindings
): Promise<ChatCompletionRequest> {
  // `model` can be absent on a malformed request: treat it as "not vision".
  const model = request.model || "";
  const isVisionCapable =
    model.includes("gemini") ||
    model.includes("claude") ||
    model.includes("gpt") ||
    model.includes("antigravity");

  if (isVisionCapable) return request;

  let hasImages = false;
  for (const msg of request.messages) {
    if (Array.isArray(msg.content)) {
      if (msg.content.some((p) => p.type === "image_url")) {
        hasImages = true;
        break;
      }
    }
  }

  if (!hasImages) return request;

  console.log(`[Modality Bridge] Image detected for text-only model (${model}). Running visual transcription...`);

  const updatedMessages: ChatMessage[] = [];

  for (const msg of request.messages) {
    if (!Array.isArray(msg.content)) {
      updatedMessages.push(msg);
      continue;
    }

    const newParts: ChatMessageContentPart[] = [];

    for (const part of msg.content) {
      if (part.type === "text") {
        newParts.push(part);
      } else if (part.type === "image_url") {
        try {
          const description = await describeImageWithVision(part.image_url.url, env);
          newParts.push({
            type: "text",
            text: `\n[Modality Bridge - Attached Image Description]:\n${description}\n`,
          });
        } catch (err) {
          console.error("Modality bridge error:", err);
          newParts.push({
            type: "text",
            text: "\n[User attached an image - visual transcription failed]\n",
          });
        }
      }
    }

    updatedMessages.push({ ...msg, content: newParts });
  }

  return {
    ...request,
    messages: updatedMessages,
  };
}

async function describeImageWithVision(imageUrl: string, env: EnvBindings): Promise<string> {
  const credential = await selectActiveCredential(env, "gemini");
  const geminiKey = credential.apiKey;
  if (!geminiKey) return "Image attached (no Gemini API key available for visual description).";

  const visionReq: ChatCompletionRequest = {
    model: "gemini-2.5-flash",
    messages: [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "Describe this image clearly, highlighting any text, tables, charts, code, or developer-relevant details.",
          },
          {
            type: "image_url",
            image_url: { url: imageUrl },
          },
        ],
      },
    ],
    max_tokens: 1000,
    stream: false,
  };

  const adminCfg = await getAdminConfig(env).catch(() => null);
  const res = await executeOpenAICompatible(
    visionReq,
    "gemini",
    geminiKey,
    "gemini-2.5-flash",
    undefined,
    undefined,
    undefined,
    adminCfg?.providerProxyUrls?.["gemini"],
    undefined,
    undefined,
    env
  );
  if (!res.ok) return "Unable to transcribe image.";

  const data = (await res.json()) as any;
  return data.choices?.[0]?.message?.content || "Image analyzed.";
}
