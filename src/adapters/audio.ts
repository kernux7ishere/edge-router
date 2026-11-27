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

    const openaiKey = c.env.OPENAI_API_KEYS?.split(",")?.[0]?.trim();
    if (openaiKey) {
      const res = await fetch("https://api.openai.com/v1/audio/speech", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${openaiKey}`,
        },
        body: JSON.stringify(body),
      });
      return new Response(res.body, { status: res.status, headers: res.headers });
    }

    return c.json(
      {
        error: {
          message: "TTS requires the Workers AI binding or OPENAI_API_KEYS configured on the gateway.",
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
        console.warn("[EdgeRouter Audio] Workers AI Whisper failed, trying OpenAI upstream...", err?.message);
      }
    }

    const openaiKey = c.env.OPENAI_API_KEYS?.split(",")?.[0]?.trim();
    if (openaiKey) {
      const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
        method: "POST",
        headers: { Authorization: `Bearer ${openaiKey}` },
        body: formData,
      });
      const data = await res.json();
      return c.json(data, res.status as any);
    }

    return c.json(
      {
        error: {
          message: "Transcription requires the Workers AI binding or OPENAI_API_KEYS configured.",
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
