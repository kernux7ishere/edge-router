// Audio endpoints (/v1/audio/speech, /v1/audio/transcriptions, /v1/audio/translations).

import type { Context } from "hono";
import type { EnvBindings } from "@/types/provider";
import { getAdminConfigShared } from "@/admin/store";
import { stripTrailingSlashes } from "@/config/providerAliases";
import { egressFetchWithFallback } from "@/routing/egress";

export const MAX_SPEECH_INPUT_CHARS = 4_096;
export const MAX_AUDIO_UPLOAD_BYTES = 25 * 1024 * 1024;

const SUPPORTED_MELOTTS_LANGS = new Set(["en", "es", "fr", "zh", "ja", "ko"]);
const LANG_SPLIT_RE = /[-_]/;

function jsonApiError(
  status: number,
  message: string,
  type: string,
  extra?: Record<string, unknown>,
): Response {
  return Response.json({ error: { message, type, ...extra } }, { status });
}

export function resolveSpeechLanguage(body: Record<string, unknown>): string {
  const raw =
    typeof body.language === "string"
      ? body.language
      : typeof body.lang === "string"
        ? body.lang
        : "";
  const primary = raw.trim().toLowerCase().split(LANG_SPLIT_RE)[0];
  return SUPPORTED_MELOTTS_LANGS.has(primary) ? primary : "en";
}

export function audioTooLargeResponse(size: number, limit = MAX_AUDIO_UPLOAD_BYTES): Response {
  return jsonApiError(
    413,
    `Audio file is too large (${size} bytes); the limit is ${limit} bytes (25 MB).`,
    "invalid_request_error",
    { code: "file_too_large" },
  );
}

export function oversizeUploadResponse(
  contentLength: string | null | undefined,
  limit = MAX_AUDIO_UPLOAD_BYTES,
): Response | null {
  if (!contentLength) return null;
  const bytes = Number(contentLength);
  return Number.isFinite(bytes) && bytes > limit ? audioTooLargeResponse(bytes, limit) : null;
}

async function extractUploadedAudio(
  c: Context<{ Bindings: EnvBindings }>,
): Promise<{ file: File } | { response: Response }> {
  const headerGuard = oversizeUploadResponse(c.req.header("content-length"));
  if (headerGuard) return { response: headerGuard };

  const formData = await c.req.formData().catch(() => null);
  if (!formData) {
    return { response: jsonApiError(400, "Multipart FormData is required", "invalid_request_error") };
  }

  const uploaded = formData.get("file") as File | null;
  if (!uploaded || typeof uploaded === "string") {
    return { response: jsonApiError(400, "File field 'file' is required", "invalid_request_error") };
  }

  if (uploaded.size > MAX_AUDIO_UPLOAD_BYTES) {
    return { response: audioTooLargeResponse(uploaded.size) };
  }

  return { file: uploaded };
}

/** POST /v1/audio/speech via Cloudflare Workers AI MeloTTS binding. */
export async function handleAudioSpeech(c: Context<{ Bindings: EnvBindings }>) {
  try {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const rawInput = body.input || body.prompt;
    if (!rawInput) {
      return jsonApiError(400, "'input' is required", "invalid_request_error");
    }

    const text = String(rawInput);
    if (text.length > MAX_SPEECH_INPUT_CHARS) {
      return jsonApiError(
        413,
        `'input' is too long (${text.length} chars); the limit is ${MAX_SPEECH_INPUT_CHARS} chars.`,
        "invalid_request_error",
        { code: "input_too_long", limit_chars: MAX_SPEECH_INPUT_CHARS },
      );
    }

    if (c.env.AI) {
      try {
        const audio = await c.env.AI.run("@cf/myshell/melotts", {
          text,
          lang: resolveSpeechLanguage(body),
        });
        if (audio) {
          return new Response(audio, { headers: { "Content-Type": "audio/mpeg" } });
        }
      } catch {
        // Fall through to 503 when Workers AI TTS invocation fails
      }
    }

    return jsonApiError(
      503,
      "TTS requires the Workers AI binding (env.AI) on the gateway; no OpenAI fallback is configured.",
      "service_unavailable",
    );
  } catch (err: any) {
    return jsonApiError(500, err?.message || "Audio synthesis failed", "api_error");
  }
}

/** POST /v1/audio/transcriptions via Cloudflare Workers AI Whisper binding. */
export async function handleAudioTranscriptions(c: Context<{ Bindings: EnvBindings }>) {
  try {
    const parsed = await extractUploadedAudio(c);
    if ("response" in parsed) return parsed.response;

    if (c.env.AI) {
      try {
        const bytes = new Uint8Array(await parsed.file.arrayBuffer());
        const transcript = await c.env.AI.run("@cf/openai/whisper", {
          audio: Array.from(bytes),
        });
        return c.json(transcript);
      } catch (err: any) {
        console.warn("[EdgeRouter Audio] Workers AI Whisper failed:", err?.message);
      }
    }

    return jsonApiError(
      503,
      "Transcription requires the Workers AI binding (env.AI).",
      "service_unavailable",
    );
  } catch (err: any) {
    return jsonApiError(500, err?.message || "Audio transcription failed", "api_error");
  }
}

async function forwardOpenAITranslation(
  c: Context<{ Bindings: EnvBindings }>,
  file: File,
): Promise<Response | null> {
  const env = c.env as EnvBindings & { OPENAI_API_KEY?: string; OPENAI_BASE_URL?: string };
  const apiKey = env.OPENAI_API_KEY?.trim();
  if (!apiKey) return null;

  const baseUrl = stripTrailingSlashes(env.OPENAI_BASE_URL || "https://api.openai.com/v1");
  const form = new FormData();
  form.set("file", file, file.name || "audio.mp3");
  form.set("model", c.req.header("x-audio-model") || "whisper-1");
  form.set("task", "translate");

  const ps = (await getAdminConfigShared(env)).providerSettings?.openai;
  const setting = ps ? { mode: ps.egressMode, region: ps.egressRegion } : undefined;
  const { response: upstream } = await egressFetchWithFallback(
    env,
    "openai",
    `${baseUrl}/audio/translations`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
      signal: AbortSignal.timeout(60_000),
    },
    undefined,
    setting,
  );

  const rawText = await upstream.text();
  let normalizedJson: string;
  try {
    normalizedJson = JSON.stringify(JSON.parse(rawText));
  } catch {
    normalizedJson = JSON.stringify({
      error: { message: rawText.slice(0, 400), type: "upstream_error" },
    });
  }

  return new Response(normalizedJson, {
    status: upstream.status,
    headers: { "Content-Type": "application/json" },
  });
}

/** POST /v1/audio/translations via OpenAI whisper-1 (returns 501 when unavailable). */
export async function handleAudioTranslations(c: Context<{ Bindings: EnvBindings }>) {
  try {
    const parsed = await extractUploadedAudio(c);
    if ("response" in parsed) return parsed.response;

    const translated = await forwardOpenAITranslation(c, parsed.file);
    if (translated) return translated;

    return jsonApiError(
      501,
      "Audio translation requires an OpenAI-compatible whisper-1 provider (task=translate); the Workers AI Whisper binding can only transcribe. Use /v1/audio/transcriptions instead.",
      "invalid_request_error",
      { code: "not_supported" },
    );
  } catch (err: any) {
    return jsonApiError(500, err?.message || "Audio translation failed", "api_error");
  }
}
