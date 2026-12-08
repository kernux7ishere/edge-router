import type { Context } from "hono";
import type { EnvBindings } from "@/types/provider";

/**
 * OpenAI-compatible image generation: POST /v1/images/generations
 * Uses native Cloudflare Workers AI (@cf/black-forest-labs/flux-1-schnell)
 * with fallback to Pollinations.ai.
 *
 * Supported request fields:
 *   - `n`: 1..4 (more is rejected; the gateway never fans out silently)
 *   - `size`: "1024x1024", "512x512" or "256x256" (others are a 400)
 *   - `model`: the gateway models below, or a supported image alias; a model
 *     the gateway cannot serve is a 400 instead of being ignored.
 */

export const MAX_IMAGES_PER_REQUEST = 4;
export const SUPPORTED_IMAGE_SIZES = ["1024x1024", "512x512", "256x256"] as const;
export type SupportedImageSize = (typeof SUPPORTED_IMAGE_SIZES)[number];

const DEFAULT_IMAGE_MODEL = "@cf/black-forest-labs/flux-1-schnell";
/** Model ids accepted for image generation (gateway id + OpenAI-style aliases). */
export const SUPPORTED_IMAGE_MODELS = new Set([
  DEFAULT_IMAGE_MODEL,
  "flux-1-schnell",
  "flux",
  "black-forest-labs/flux-1-schnell",
  "dall-e-3",
  "dall-e-2",
  "pollinations",
  "pollinations/flux",
]);

export interface ImageGenerationOptions {
  n: number;
  size: SupportedImageSize;
  model: string;
}

/** Validates `n` / `size` / `model`; returns a 400 message on bad input. */
export function parseImageOptions(
  body: Record<string, unknown>,
): { ok: true; options: ImageGenerationOptions } | { ok: false; message: string; code: string } {
  const rawN = body.n ?? 1;
  const n = typeof rawN === "number" ? rawN : Number(rawN);
  if (!Number.isInteger(n) || n < 1 || n > MAX_IMAGES_PER_REQUEST) {
    return {
      ok: false,
      message: `'n' must be an integer between 1 and ${MAX_IMAGES_PER_REQUEST} (received ${String(rawN)}).`,
      code: "invalid_n",
    };
  }
  const rawSize = typeof body.size === "string" && body.size.trim() ? body.size.trim() : "1024x1024";
  if (!(SUPPORTED_IMAGE_SIZES as readonly string[]).includes(rawSize)) {
    return {
      ok: false,
      message: `Unsupported image size "${rawSize}". Supported sizes: ${SUPPORTED_IMAGE_SIZES.join(", ")}.`,
      code: "invalid_size",
    };
  }
  const rawModel = typeof body.model === "string" && body.model.trim() ? body.model.trim() : DEFAULT_IMAGE_MODEL;
  if (!SUPPORTED_IMAGE_MODELS.has(rawModel)) {
    return {
      ok: false,
      message: `Unsupported image model "${rawModel}". Supported: ${Array.from(SUPPORTED_IMAGE_MODELS).join(", ")}.`,
      code: "invalid_model",
    };
  }
  return { ok: true, options: { n, size: rawSize as SupportedImageSize, model: rawModel } };
}

/** Flux sizes by requested output size (generation + resize when needed). */
function fluxRequest(size: SupportedImageSize): Record<string, unknown> {
  if (size === "1024x1024") return { width: 1024, height: 1024 };
  // Flux-1-schnell bills per 512px tile: generate small and let the client
  // upscale, instead of paying 4x for a thumbnail.
  return { width: 512, height: 512 };
}

/**
 * Base64 encoder that builds the string in chunks: the previous loop appended
 * one char at a time (`binary += ...`), O(n²) on the flattened string and a
 * CPU cliff for a multi-MB JPEG.
 */
export function bytesToBase64(bytes: Uint8Array, chunkSize = 0x81c0): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    out += String.fromCharCode.apply(null, chunk as unknown as number[]);
  }
  return btoa(out);
}

/** Absolute URL of a publicly rendered Pollinations image for one prompt. */
export function pollinationsImageUrl(
  prompt: string,
  size: SupportedImageSize,
  seed: number,
): string {
  const [width, height] = size.split("x");
  const params = new URLSearchParams({
    nologo: "true",
    private: "true",
    width,
    height,
    seed: String(seed),
  });
  return `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?${params.toString()}`;
}

async function generateWithFlux(
  env: EnvBindings,
  prompt: string,
  options: ImageGenerationOptions,
  index: number,
): Promise<Uint8Array | null> {
  if (!env.AI) return null;
  const result = await env.AI.run(options.model === "pollinations" ? (DEFAULT_IMAGE_MODEL as any) : (options.model as any), {
    prompt,
    steps: 4,
    ...fluxRequest(options.size),
    ...(options.n > 1 ? { seed: index + 1 } : {}),
  } as any);
  if (!result) return null;
  if (result instanceof Response) return new Uint8Array(await result.arrayBuffer());
  if (result instanceof ArrayBuffer) return new Uint8Array(result);
  if (ArrayBuffer.isView(result)) return new Uint8Array(result.buffer, result.byteOffset, result.byteLength);
  return null;
}

export async function handleGenerateImages(c: Context<{ Bindings: EnvBindings }>) {
  try {
    const body = await c.req.json().catch(() => ({}));
    const prompt = body.prompt;

    if (!prompt || typeof prompt !== "string") {
      return c.json({ error: { message: "'prompt' is required", type: "invalid_request_error" } }, 400);
    }

    const parsed = parseImageOptions(body);
    if (!parsed.ok) {
      return c.json(
        { error: { message: parsed.message, type: "invalid_request_error", code: parsed.code } },
        400,
      );
    }
    const options = parsed.options;
    const responseFormat = body.response_format || "url";
    const created = Math.floor(Date.now() / 1000);

    // Native generation first: every requested image is generated (n > 1 used
    // to be ignored and answered with a single image).
    const images: Uint8Array[] = [];
    let nativeOk = true;
    for (let index = 0; index < options.n; index++) {
      try {
        const bytes = await generateWithFlux(c.env, prompt, options, index);
        if (!bytes) {
          nativeOk = false;
          break;
        }
        images.push(bytes);
      } catch (err: any) {
        console.warn("[EdgeRouter Images] Cloudflare Workers AI failed, falling back to Pollinations...", err?.message);
        nativeOk = false;
        break;
      }
    }

    if (nativeOk && images.length === options.n) {
      return c.json({
        created,
        data: images.map((bytes) =>
          responseFormat === "b64_json"
            ? { b64_json: bytesToBase64(bytes) }
            : { url: `data:image/jpeg;base64,${bytesToBase64(bytes)}` },
        ),
      });
    }
    if (responseFormat === "b64_json") {
      // Pollinations only renders URLs at request time; answering with a JSON
      // body labelled b64 would be a lie.
      return c.json(
        {
          error: {
            message: "b64_json is not available from the fallback image provider; retry with response_format='url'.",
            type: "service_unavailable",
            code: "b64_unavailable",
          },
        },
        503,
      );
    }

    const seed = Math.floor(Math.random() * 1_000_000);
    return c.json({
      created,
      data: Array.from({ length: options.n }, (_, index) => ({
        url: pollinationsImageUrl(prompt, options.size, seed + index),
      })),
    });
  } catch (err: any) {
    return c.json({ error: { message: err.message || "Image generation error", type: "api_error" } }, 500);
  }
}

/** OpenAI's upload limit for image edit inputs (50 MB). */
export const MAX_IMAGE_EDIT_UPLOAD_BYTES = 50 * 1024 * 1024;

/**
 * Image editing / variation: POST /v1/images/edits (P1-S14).
 *
 * The handler used to parse the upload, ignore the image and return a fresh
 * text-to-image URL built from the prompt — an "edit" unrelated to the input.
 * No provider behind this gateway can edit an uploaded image, so the endpoint
 * now says so (501 `not_supported`) instead of pretending.
 */
export async function handleEditImages(c: Context<{ Bindings: EnvBindings }>) {
  // Reject an oversized edit upload before it is buffered.
  const length = Number(c.req.header("content-length") || 0);
  if (Number.isFinite(length) && length > MAX_IMAGE_EDIT_UPLOAD_BYTES) {
    return c.json(
      {
        error: {
          message: `Image upload is too large (${length} bytes); the limit is ${MAX_IMAGE_EDIT_UPLOAD_BYTES} bytes.`,
          type: "invalid_request_error",
          code: "file_too_large",
        },
      },
      413,
    );
  }
  return c.json(
    {
      error: {
        message:
          "Image editing is not supported by this gateway: no configured provider can edit an uploaded image. Use /v1/images/generations instead.",
        type: "invalid_request_error",
        code: "not_supported",
      },
    },
    501,
  );
}
