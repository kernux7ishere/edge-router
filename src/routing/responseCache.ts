import type { EnvBindings } from "@/types/provider";
import type { ChatCompletionRequest } from "@/types/openai";

/**
 * Response cache using Cloudflare Cache API.
 * Cache key = SHA-256(model + messages + temperature + max_tokens + tools).
 * Only caches non-streaming, deterministic requests (temperature <= 0.1).
 */

const DEFAULT_TTL = 3600;
const HEX_BYTE = Array.from({ length: 256 }, (_, b) => b.toString(16).padStart(2, "0"));

async function computeCacheKey(request: ChatCompletionRequest): Promise<string> {
  const payload = JSON.stringify({
    model: request.model,
    messages: request.messages,
    temperature: request.temperature ?? 1,
    max_tokens: request.max_tokens,
    tools: request.tools?.map((t) => t.function.name).sort(),
  });
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload));
  const bytes = new Uint8Array(hash);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) hex += HEX_BYTE[bytes[i]];
  return `https://cache.edgerouter.internal/v1/completions/${hex}`;
}

function isCacheable(request: ChatCompletionRequest): boolean {
  if (request.stream) return false;
  const temp = request.temperature ?? 1;
  return temp <= 0.1;
}

export async function getCachedResponse(request: ChatCompletionRequest): Promise<Response | null> {
  if (!isCacheable(request)) return null;
  try {
    const cache = caches.default;
    const key = await computeCacheKey(request);
    const cached = await cache.match(new Request(key));
    if (cached) {
      const body = await cached.text();
      return new Response(body, {
        headers: {
          "Content-Type": "application/json",
          "X-Cache": "HIT",
          "X-Cache-Key": key.split("/").pop() || "",
        },
      });
    }
  } catch {}
  return null;
}

export async function cacheResponse(
  request: ChatCompletionRequest,
  response: Response,
  env: EnvBindings
): Promise<void> {
  if (!isCacheable(request)) return;
  try {
    const cache = caches.default;
    const key = await computeCacheKey(request);
    const ttl = parseInt((env as any).CACHE_TTL_SECONDS || "", 10) || DEFAULT_TTL;
    const body = await response.clone().text();
    const cacheResp = new Response(body, {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": `public, max-age=${ttl}`,
        "X-Cache": "MISS",
      },
    });
    await cache.put(new Request(key), cacheResp);
  } catch {}
}
