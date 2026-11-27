import type { Context } from "hono";
import type { EnvBindings } from "@/types/provider";

/**
 * OpenAI-compatible image generation: POST /v1/images/generations
 * Uses native Cloudflare Workers AI (@cf/black-forest-labs/flux-1-schnell)
 * with fallback to Pollinations.ai.
 */
export async function handleGenerateImages(c: Context<{ Bindings: EnvBindings }>) {
  try {
    const body = await c.req.json().catch(() => ({}));
    const prompt = body.prompt;

    if (!prompt) {
      return c.json({ error: { message: "'prompt' is required", type: "invalid_request_error" } }, 400);
    }

    const responseFormat = body.response_format || "url";

    if (c.env.AI) {
      try {
        const cfImage = await c.env.AI.run("@cf/black-forest-labs/flux-1-schnell", {
          prompt,
          steps: 4,
        });

        if (cfImage) {
          const arrayBuffer = cfImage instanceof Response ? await cfImage.arrayBuffer() : cfImage;
          const bytes = new Uint8Array(arrayBuffer);
          let binary = "";
          for (let i = 0; i < bytes.byteLength; i++) {
            binary += String.fromCharCode(bytes[i]);
          }
          const base64 = btoa(binary);

          return c.json({
            created: Math.floor(Date.now() / 1000),
            data: [
              responseFormat === "b64_json"
                ? { b64_json: base64 }
                : { url: `data:image/jpeg;base64,${base64}` },
            ],
          });
        }
      } catch (err: any) {
        console.warn("[EdgeRouter Images] Cloudflare Workers AI failed, falling back to Pollinations...", err?.message);
      }
    }

    const encodedPrompt = encodeURIComponent(prompt);
    const pollinationsUrl = `https://image.pollinations.ai/prompt/${encodedPrompt}?nologo=true&private=true`;

    return c.json({
      created: Math.floor(Date.now() / 1000),
      data: [{ url: pollinationsUrl }],
    });
  } catch (err: any) {
    return c.json({ error: { message: err.message || "Image generation error", type: "api_error" } }, 500);
  }
}

/**
 * Image editing / variation: POST /v1/images/edits
 */
export async function handleEditImages(c: Context<{ Bindings: EnvBindings }>) {
  try {
    const formData = await c.req.formData().catch(() => null);
    const prompt = formData?.get("prompt")?.toString() || "enhance image";
    const encodedPrompt = encodeURIComponent(prompt);

    return c.json({
      created: Math.floor(Date.now() / 1000),
      data: [{ url: `https://image.pollinations.ai/prompt/${encodedPrompt}?nologo=true` }],
    });
  } catch (err: any) {
    return c.json({ error: { message: err.message || "Image edit error", type: "api_error" } }, 500);
  }
}
