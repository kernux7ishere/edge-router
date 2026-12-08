import type { Context } from "hono";
import type { EnvBindings } from "@/types/provider";
import { getAdminConfigShared } from "@/admin/store";
import { egressFetchWithFallback } from "@/routing/egress";

/** Largest `/v1/audio/speech` input accepted (chars). */
export const MAX_SPEECH_INPUT_CHARS = 4_096;

/** ISO-639-1 codes the Workers AI MeloTTS voice understands. */
const MELOTTS_LANGS = new Set(["en", "es", "fr", "zh", "ja", "ko"]);

/**
 * Resolves the TTS language: the request's `language` field (or a
 * MeloTTS-style `lang`), falling back to English only when it names an
 * unsupported language. `body.voice` is ignored: MeloTTS has one voice.
 */
export function resolveSpeechLanguage(body: Record<string, unknown>): string {
  const raw = typeof body.language === "string" ? body.language : typeof body.lang === "string" ? body.lang : "";
  const code = raw.trim().toLowerCase().split(/[-_]/)[0];
  return MELOTTS_LANGS.has(code) ? code : "en";
}

/**
 * Text-to-Speech: POST /v1/audio/speech
 *
 * Converts text to speech via the Cloudflare Workers AI MeloTTS binding. There
 * is no OpenAI fallback: when `env.AI` is missing the endpoint answers 503.
 */
export async function handleAudioSpeech(c: Context<{ Bindings: EnvBindings }>) {
  try {
    const body = await c.req.json().catch(() => ({}));
    const rawInput = body.input || body.prompt;

    if (!rawInput) {
      return c.json({ error: { message: "'input' is required", type: "invalid_request_error" } }, 400);
    }
    const input = String(rawInput);
    if (input.length > MAX_SPEECH_INPUT_CHARS) {
      return c.json(
        {
          error: {
            message: `'input' is too long (${input.length} chars); the limit is ${MAX_SPEECH_INPUT_CHARS} chars.`,
            type: "invalid_request_error",
            code: "input_too_long",
            limit_chars: MAX_SPEECH_INPUT_CHARS,
          },
        },
        413,
      );
    }

    if (c.env.AI) {
      try {
        const audioRes = await c.env.AI.run("@cf/myshell/melotts" as any, {
          text: input,
          // Honour the caller's language (the field used to be hardcoded "en").
          lang: resolveSpeechLanguage(body),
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
          message: "TTS requires the Workers AI binding (env.AI) on the gateway; no OpenAI fallback is configured.",
          type: "service_unavailable",
        },
      },
      503
    );
  } catch (err: any) {
    return c.json({ error: { message: err.message, type: "api_error" } }, 500);
  }
}

/** OpenAI's upload limit for audio files (25 MB). */
export const MAX_AUDIO_UPLOAD_BYTES = 25 * 1024 * 1024;

/** 413 response for an upload that is too large (checked before buffering). */
export function audioTooLargeResponse(size: number, limit = MAX_AUDIO_UPLOAD_BYTES): Response {
  return Response.json(
    {
      error: {
        message: `Audio file is too large (${size} bytes); the limit is ${limit} bytes (25 MB).`,
        type: "invalid_request_error",
        code: "file_too_large",
      },
    },
    { status: 413 },
  );
}

/**
 * Size guard for a multipart upload (P1-S13): the Content-Length header is
 * checked before the body is read at all, so an oversized upload is rejected
 * without ever being buffered into the isolate's memory.
 */
export function oversizeUploadResponse(contentLength: string | null | undefined, limit = MAX_AUDIO_UPLOAD_BYTES): Response | null {
  if (!contentLength) return null;
  const size = Number(contentLength);
  return Number.isFinite(size) && size > limit ? audioTooLargeResponse(size, limit) : null;
}

async function readAudioForm(c: Context<{ Bindings: EnvBindings }>): Promise<
  { file: File } | { response: Response }
> {
  // P1-S13: reject before `formData()` buffers the whole upload.
  const tooLarge = oversizeUploadResponse(c.req.header("content-length"));
  if (tooLarge) return { response: tooLarge };
  const formData = await c.req.formData().catch(() => null);
  if (!formData) {
    return {
      response: c.json({ error: { message: "Multipart FormData is required", type: "invalid_request_error" } }, 400),
    };
  }
  const file = formData.get("file") as File | null;
  if (!file || typeof file === "string") {
    return { response: c.json({ error: { message: "File field 'file' is required", type: "invalid_request_error" } }, 400) };
  }
  if (file.size > MAX_AUDIO_UPLOAD_BYTES) return { response: audioTooLargeResponse(file.size) };
  return { file };
}

/**
 * Audio transcription: POST /v1/audio/transcriptions
 * Uses Cloudflare Workers AI (@cf/openai/whisper) or OpenAI fallback.
 */
export async function handleAudioTranscriptions(c: Context<{ Bindings: EnvBindings }>) {
  try {
    const form = await readAudioForm(c);
    if ("response" in form) return form.response;
    const file = form.file;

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
 * Audio translation to English: POST /v1/audio/translations (P1-S12).
 *
 * Cloudflare's Whisper binding (`@cf/openai/whisper`) only transcribes (task is
 * fixed), so translation cannot be served without an OpenAI-compatible
 * `whisper-1` endpoint. The endpoint used to return the raw transcript (the
 * source language), silently breaking the API contract: it now answers 501
 * `not_supported` when translation is unavailable, and passes `task: "translate"`
 * through when a configured provider offers the OpenAI audio API.
 */
export async function handleAudioTranslations(c: Context<{ Bindings: EnvBindings }>) {
  try {
    const form = await readAudioForm(c);
    if ("response" in form) return form.response;
    const upstream = await translateWithOpenAi(c, form.file);
    if (upstream) return upstream;
    return c.json(
      {
        error: {
          message:
            "Audio translation requires an OpenAI-compatible whisper-1 provider (task=translate); the Workers AI Whisper binding can only transcribe. Use /v1/audio/transcriptions instead.",
          type: "invalid_request_error",
          code: "not_supported",
        },
      },
      501,
    );
  } catch (err: any) {
    return c.json({ error: { message: err.message, type: "api_error" } }, 500);
  }
}

/**
 * Real translation via a configured OpenAI `whisper-1` audio endpoint: the
 * file is re-posted as multipart with `task=translate`. Returns null when no
 * such provider is usable.
 */
async function translateWithOpenAi(
  c: Context<{ Bindings: EnvBindings }>,
  file: File,
): Promise<Response | null> {
  const env = c.env as EnvBindings & {
    OPENAI_API_KEY?: string;
    OPENAI_BASE_URL?: string;
  };
  const apiKey = env.OPENAI_API_KEY?.trim();
  if (!apiKey) return null;
  const base = (env.OPENAI_BASE_URL?.trim() || "https://api.openai.com/v1").replace(/\/+$/, "");
  const form = new FormData();
  const model = c.req.header("x-audio-model") || "whisper-1";
  form.set("file", file, file.name || "audio.mp3");
  form.set("model", model);
  // The OpenAI audio API translates with the `translate` task (whisper-1 only).
  form.set("task", "translate");
  // Same egress funnel as every other provider (direct unless the operator
  // configured a Durable Object for `openai`).
  const ps = (await getAdminConfigShared(env)).providerSettings?.openai;
  const setting = ps ? { mode: ps.egressMode, region: ps.egressRegion } : undefined;
  const res = (
    await egressFetchWithFallback(
      env,
      "openai",
      `${base}/audio/translations`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}` },
        body: form,
        signal: AbortSignal.timeout(60_000),
      },
      undefined,
      setting,
    )
  ).response;
  const text = await res.text();
  let payload: string;
  try {
    // The OpenAI shape is `{text}`; keep it as the endpoint's answer.
    payload = JSON.stringify(JSON.parse(text));
  } catch {
    payload = JSON.stringify({ error: { message: text.slice(0, 400), type: "upstream_error" } });
  }
  return new Response(payload, {
    status: res.status,
    headers: { "Content-Type": "application/json" },
  });
}
