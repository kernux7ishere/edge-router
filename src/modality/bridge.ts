import { getAdminConfigShared } from "@/admin/store";
import type { AdminConfig } from "@/admin/store";
import type { AuthPrincipal } from "@/admin/auth";
import { executeOpenAICompatible } from "@/adapters/openai-compatible";
import { selectActiveCredential } from "@/routing/keyPool";
import { authorizeApiRequest, recordRequestUsage } from "@/routing/cascade";
import type { ChatCompletionRequest, ChatMessage, ChatMessageContentPart } from "@/types/openai";
import type { EnvBindings } from "@/types/provider";

/** Vision model the bridge calls (unchanged default, QA-ROUND3 P1-A5). */
const VISION_MODEL = "gemini-2.5-flash";

/**
 * Detects image parts when targeting a text-only model and transcribes them
 * via Gemini Flash before forwarding the prompt.
 */
export interface ModalityBridgeOptions {
  /**
   * Caller identity: the vision call runs on the admin's Gemini key, so it is
   * charged to (and gated by) the requesting key instead of staying invisible
   * (QA-ROUND3 P1-A5).
   */
  principal?: AuthPrincipal | null;
  ctx?: ExecutionContext;
  adminConfig?: AdminConfig | null;
}

/**
 * The bridge throws `ModalityGateError` when the caller may not use the vision
 * model; the chat handler turns it into a 403.
 */
export class ModalityGateError extends Error {
  constructor(public readonly response: Response) {
    super("modality bridge refused");
  }
}

export async function applyModalityBridge(
  request: ChatCompletionRequest,
  env: EnvBindings,
  options: ModalityBridgeOptions = {},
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
          const description = await describeImageWithVision(part.image_url.url, env, options);
          newParts.push({
            type: "text",
            text: `\n[Modality Bridge - Attached Image Description]:\n${description}\n`,
          });
        } catch (err) {
          // A refused vision call must reach the client as 403, not as a
          // placeholder "transcription failed" note (P1-A5).
          if (err instanceof ModalityGateError) throw err;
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

async function describeImageWithVision(
  imageUrl: string,
  env: EnvBindings,
  options: ModalityBridgeOptions = {},
): Promise<string> {
  const { principal, ctx } = options;
  if (principal) {
    // The vision model is paid on the admin's key: a restricted key must be
    // allowed to use it, and it counts against RPM/budget like any call.
    const adminCfg = options.adminConfig ?? (await getAdminConfigShared(env).catch(() => null));
    const refused = await authorizeApiRequest(
      { model: `gemini/${VISION_MODEL}` },
      env,
      adminCfg as AdminConfig,
      principal,
      ctx,
    );
    if (refused) throw new ModalityGateError(refused);
  }
  const credential = await selectActiveCredential(env, "gemini");
  const geminiKey = credential.apiKey;
  if (!geminiKey) return "Image attached (no Gemini API key available for visual description).";

  const visionReq: ChatCompletionRequest = {
    model: VISION_MODEL,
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

  const adminCfg = options.adminConfig ?? (await getAdminConfigShared(env).catch(() => null));
  const res = await executeOpenAICompatible(
    visionReq,
    "gemini",
    geminiKey,
    VISION_MODEL,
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
  // Charge the caller for the vision tokens (the admin's key paid for them).
  const usage = data?.usage as { prompt_tokens?: number; completion_tokens?: number } | undefined;
  if (principal && usage) {
    recordRequestUsage(
      env,
      principal,
      "gemini",
      Number(usage.prompt_tokens) || 0,
      Number(usage.completion_tokens) || 0,
      ctx,
      options.adminConfig ?? undefined,
    );
  }
  return data.choices?.[0]?.message?.content || "Image analyzed.";
}
