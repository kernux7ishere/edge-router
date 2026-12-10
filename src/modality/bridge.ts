// Visual modality bridge: transcribes attached images for text-only target models via Gemini Flash.

import { getAdminConfigShared, type AdminConfig } from "@/admin/store";
import type { AuthPrincipal } from "@/admin/auth";
import { executeOpenAICompatible } from "@/adapters/openai-compatible";
import { selectActiveCredential } from "@/routing/keyPool";
import { authorizeApiRequest, recordRequestUsage } from "@/routing/cascade";
import type { ChatCompletionRequest, ChatMessage, ChatMessageContentPart } from "@/types/openai";
import type { EnvBindings } from "@/types/provider";

const BRIDGE_VISION_MODEL = "gemini-2.5-flash";
const NATIVE_VISION_RE = /gemini|claude|gpt|antigravity/;

export type ModalityBridgeOptions = {
  principal?: AuthPrincipal | null;
  ctx?: ExecutionContext;
  adminConfig?: AdminConfig | null;
};

export class ModalityGateError extends Error {
  constructor(public readonly response: Response) {
    super("modality bridge refused");
    this.name = "ModalityGateError";
  }
}

function requestContainsImages(messages: readonly ChatMessage[]): boolean {
  for (let i = 0; i < messages.length; i++) {
    const content = messages[i].content;
    if (!Array.isArray(content)) continue;
    for (let j = 0; j < content.length; j++) {
      if (content[j].type === "image_url") return true;
    }
  }
  return false;
}

async function transcribeImage(
  imageUrl: string,
  env: EnvBindings,
  adminCfg: AdminConfig | null,
  options: ModalityBridgeOptions,
): Promise<string> {
  const { principal, ctx } = options;

  if (principal) {
    const refused = await authorizeApiRequest(
      { model: `gemini/${BRIDGE_VISION_MODEL}` },
      env,
      adminCfg as AdminConfig,
      principal,
      ctx,
    );
    if (refused) throw new ModalityGateError(refused);
  }

  const { apiKey } = await selectActiveCredential(env, "gemini");
  if (!apiKey) return "Image attached (no Gemini API key available for visual description).";

  const visionPrompt: ChatCompletionRequest = {
    model: BRIDGE_VISION_MODEL,
    messages: [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "Describe this image clearly, highlighting any text, tables, charts, code, or developer-relevant details.",
          },
          { type: "image_url", image_url: { url: imageUrl } },
        ],
      },
    ],
    max_tokens: 1000,
    stream: false,
  };

  const res = await executeOpenAICompatible(
    visionPrompt,
    "gemini",
    apiKey,
    BRIDGE_VISION_MODEL,
    undefined,
    undefined,
    undefined,
    adminCfg?.providerProxyUrls?.gemini,
    undefined,
    undefined,
    env,
  );
  if (!res.ok) return "Unable to transcribe image.";

  const payload = (await res.json()) as any;
  const usage = payload?.usage as { prompt_tokens?: number; completion_tokens?: number } | undefined;
  if (principal && usage) {
    recordRequestUsage(
      env,
      principal,
      "gemini",
      Number(usage.prompt_tokens) || 0,
      Number(usage.completion_tokens) || 0,
      ctx,
      adminCfg ?? undefined,
    );
  }

  return payload?.choices?.[0]?.message?.content || "Image analyzed.";
}

export async function applyModalityBridge(
  request: ChatCompletionRequest,
  env: EnvBindings,
  options: ModalityBridgeOptions = {},
): Promise<ChatCompletionRequest> {
  const targetModel = request.model || "";
  if (NATIVE_VISION_RE.test(targetModel) || !requestContainsImages(request.messages)) {
    return request;
  }

  // Load admin config at most once across all image parts in this request.
  const adminCfg = options.adminConfig ?? (await getAdminConfigShared(env).catch(() => null));
  const rewritten: ChatMessage[] = new Array(request.messages.length);

  for (let i = 0; i < request.messages.length; i++) {
    const msg = request.messages[i];
    if (!Array.isArray(msg.content)) {
      rewritten[i] = msg;
      continue;
    }

    const parts: ChatMessageContentPart[] = [];
    for (let j = 0; j < msg.content.length; j++) {
      const part = msg.content[j];
      if (part.type === "text") {
        parts.push(part);
      } else if (part.type === "image_url") {
        try {
          const caption = await transcribeImage(part.image_url.url, env, adminCfg, options);
          parts.push({
            type: "text",
            text: `\n[Modality Bridge - Attached Image Description]:\n${caption}\n`,
          });
        } catch (err) {
          if (err instanceof ModalityGateError) throw err;
          console.error("[EdgeRouter ModalityBridge] Vision error:", err);
          parts.push({
            type: "text",
            text: "\n[User attached an image - visual transcription failed]\n",
          });
        }
      }
    }
    rewritten[i] = { ...msg, content: parts };
  }

  return { ...request, messages: rewritten };
}
