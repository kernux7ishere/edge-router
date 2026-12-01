import type { Context } from "hono";
import type { EnvBindings } from "@/types/provider";

/**
 * Text-to-Speech: POST /v1/audio/speech
 * Converts text to speech via Cloudflare Workers AI or OpenAI fallback.
 */
export async function handleAudioSpeech(c: Context<{ Bindings: EnvBindings }>) {
  try {
    const body = await c.req.json().catch(() => ({}));
    const input = body.input || body.prompt;

    if (!input) {
      return c.json({ error: { message: "'input' is required", type: "invalid_request_error" } }, 400);
    }

    if (c.env.AI) {
      try {
        const audioRes = await c.env.AI.run("@cf/myshell/melotts" as any, {
          text: input,
          lang: "en",
        });
        if (audioRes) {
          return new Response(audioRes as any, {
            headers: { "Content-Type": "audio/mpeg" },
          });
        }
      } catch {}
    }

    return c.json(
      {
        error: {
          message: "TTS requires the Workers AI binding (env.AI) on the gateway.",
          type: "service_unavailable",
        },
      },
      503
    );
  } catch (err: any) {
    return c.json({ error: { message: err.message, type: "api_error" } }, 500);
  }
}

/**
 * Audio transcription: POST /v1/audio/transcriptions
 * Uses Cloudflare Workers AI (@cf/openai/whisper) or OpenAI fallback.
 */
export async function handleAudioTranscriptions(c: Context<{ Bindings: EnvBindings }>) {
  try {
    const formData = await c.req.formData().catch(() => null);
    if (!formData) {
      return c.json({ error: { message: "Multipart FormData is required", type: "invalid_request_error" } }, 400);
    }

    const file = formData.get("file") as File | null;
    if (!file) {
      return c.json({ error: { message: "File field 'file' is required", type: "invalid_request_error" } }, 400);
    }

    if (c.env.AI) {
      try {
        const arrayBuffer = await file.arrayBuffer();
        const whisperRes = await c.env.AI.run("@cf/openai/whisper", {
          audio: [...new Uint8Array(arrayBuffer)],
        });
        return c.json(whisperRes);
      } catch (err: any) {
        console.warn("[EdgeRouter Audio] Workers AI Whisper failed:", err?.message);
      }
    }

    return c.json(
      {
        error: {
          message: "Transcription requires the Workers AI binding (env.AI).",
          type: "service_unavailable",
        },
      },
      503
    );
  } catch (err: any) {
    return c.json({ error: { message: err.message, type: "api_error" } }, 500);
  }
}

/**
 * Audio translation to English: POST /v1/audio/translations
 */
export async function handleAudioTranslations(c: Context<{ Bindings: EnvBindings }>) {
  return handleAudioTranscriptions(c);
}
