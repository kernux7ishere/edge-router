import type { EnvBindings } from "@/types/provider";
import type { ChatCompletionRequest } from "@/types/openai";

/**
 * Response cache using Cloudflare Cache API.
 * Cache key = SHA-256 of the request's output-relevant fields (model, messages,
 * temperature, max_tokens, tools, response_format, stop, top_p, seed, n, …).
 * Only caches non-streaming, deterministic requests (temperature <= 0.1).
 *
 * When the caller still has the original raw JSON body it can pass it as
 * `rawBody`. Hashing those bytes avoids re-serializing a large request, and is
 * stricter than the field subset below (two requests that differ in any
 * parameter no longer collide).
 *
 * P1-R3: the field subset used to hold only model/messages/temperature/
 * max_tokens/tools, so once the body had been rewritten (compression / web
 * search) and `rawBody` was gone, two requests that differed only in
 * `response_format` (JSON vs text), `stop`, `top_p` or `seed` shared one key and
 * the second got the first one's response. Every field that can change the
 * output is part of the key now.
 */

const DEFAULT_TTL = 3600;
const HEX_BYTE = Array.from({ length: 256 }, (_, b) => b.toString(16).padStart(2, "0"));
const textEncoder = new TextEncoder();

/**
 * Fields that change the response bytes. Anything absent is dropped so an
 * explicit `undefined` and an omitted field hash the same way.
 */
export function responseCacheFields(request: ChatCompletionRequest): Record<string, unknown> {
  const req = request as ChatCompletionRequest & Record<string, unknown>;
  const fields: Record<string, unknown> = {
    model: request.model,
    messages: request.messages,
    temperature: request.temperature ?? 1,
    max_tokens: request.max_tokens,
    max_completion_tokens: req.max_completion_tokens,
    response_format: req.response_format,
    stop: req.stop,
    top_p: req.top_p,
    top_k: req.top_k,
    seed: req.seed,
    n: req.n,
    presence_penalty: req.presence_penalty,
    frequency_penalty: req.frequency_penalty,
    logit_bias: req.logit_bias,
    logprobs: req.logprobs,
    top_logprobs: req.top_logprobs,
    tools: request.tools,
    tool_choice: req.tool_choice,
    parallel_tool_calls: req.parallel_tool_calls,
    reasoning_effort: req.reasoning_effort,
    thinking: req.thinking,
    modalities: req.modalities,
    audio: req.audio,
  };
  for (const key of Object.keys(fields)) {
    if (fields[key] === undefined) delete fields[key];
  }
  return fields;
}

async function computeCacheKey(request: ChatCompletionRequest, rawBody?: string): Promise<string> {
  const payload =
    rawBody !== undefined && rawBody.length > 0
      ? rawBody
      : JSON.stringify(responseCacheFields(request));
  const hash = await crypto.subtle.digest("SHA-256", textEncoder.encode(payload));
  const bytes = new Uint8Array(hash);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) hex += HEX_BYTE[bytes[i]];
  return `https://cache.edgerouter.internal/v1/completions/${hex}`;
}

export function isRequestCacheable(request: ChatCompletionRequest): boolean {
  if (request.stream) return false;
  const temp = request.temperature ?? 1;
  return temp <= 0.1;
}

export async function getCachedResponse(
  request: ChatCompletionRequest,
  rawBody?: string
): Promise<Response | null> {
  if (!isRequestCacheable(request)) return null;
  try {
    const cache = caches.default;
    const key = await computeCacheKey(request, rawBody);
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

/**
 * Caches a response. The passed `response` is consumed by this callback, so
 * callers should hand in a clone of the response they return to the client.
 */
export async function cacheResponse(
  request: ChatCompletionRequest,
  response: Response,
  env: EnvBindings,
  rawBody?: string
): Promise<void> {
  if (!isRequestCacheable(request)) return;
  try {
    const cache = caches.default;
    const key = await computeCacheKey(request, rawBody);
    const ttl = parseInt((env as any).CACHE_TTL_SECONDS || "", 10) || DEFAULT_TTL;
    // `response` is already a clone owned by this callback; read it directly
    // instead of teeing the stream a second time.
    const body = await response.text();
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
