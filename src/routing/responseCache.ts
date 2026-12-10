// Deterministic chat-completion response cache backed by Cloudflare's Cache API.

import type { EnvBindings } from "@/types/provider";
import type { ChatCompletionRequest } from "@/types/openai";

const DEFAULT_CACHE_TTL_SEC = 3600;
const CACHE_URL_PREFIX = "https://cache.edgerouter.internal/v1/completions/";
const ENCODER = new TextEncoder();
const HEX_TABLE: readonly string[] = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, "0"),
);

// Output-affecting keys included when hashing a parsed request object.
const CACHE_RELEVANT_KEYS = [
  "max_tokens",
  "max_completion_tokens",
  "response_format",
  "stop",
  "top_p",
  "top_k",
  "seed",
  "n",
  "presence_penalty",
  "frequency_penalty",
  "logit_bias",
  "logprobs",
  "top_logprobs",
  "tools",
  "tool_choice",
  "parallel_tool_calls",
  "reasoning_effort",
  "thinking",
  "modalities",
  "audio",
] as const;

/**
 * Projects a chat request onto only the defined fields that affect output bytes,
 * avoiding property deletion so V8 keeps a clean object shape.
 */
export function responseCacheFields(request: ChatCompletionRequest): Record<string, unknown> {
  const source = request as ChatCompletionRequest & Record<string, unknown>;
  const projected: Record<string, unknown> = {
    model: request.model,
    messages: request.messages,
    temperature: request.temperature ?? 1,
  };
  for (let i = 0; i < CACHE_RELEVANT_KEYS.length; i++) {
    const key = CACHE_RELEVANT_KEYS[i];
    const value = source[key];
    if (value !== undefined) projected[key] = value;
  }
  return projected;
}

async function digestRequestKey(
  request: ChatCompletionRequest,
  rawBody?: string,
): Promise<{ url: string; digest: string }> {
  const serialized =
    rawBody !== undefined && rawBody.length > 0
      ? rawBody
      : JSON.stringify(responseCacheFields(request));
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", ENCODER.encode(serialized)));
  let digest = "";
  for (let i = 0; i < bytes.length; i++) digest += HEX_TABLE[bytes[i]];
  return { url: `${CACHE_URL_PREFIX}${digest}`, digest };
}

export function isRequestCacheable(request: ChatCompletionRequest): boolean {
  return !request.stream && (request.temperature ?? 1) <= 0.1;
}

export async function getCachedResponse(
  request: ChatCompletionRequest,
  rawBody?: string,
): Promise<Response | null> {
  if (!isRequestCacheable(request)) return null;
  try {
    const { url, digest } = await digestRequestKey(request, rawBody);
    const hit = await caches.default.match(new Request(url));
    if (!hit) return null;

    const payload = hit.body ?? (await hit.text());
    return new Response(payload, {
      headers: {
        "Content-Type": "application/json",
        "X-Cache": "HIT",
        "X-Cache-Key": digest,
      },
    });
  } catch {
    return null;
  }
}

/** Stores a cloned response in the edge cache; consumes the passed `response`. */
export async function cacheResponse(
  request: ChatCompletionRequest,
  response: Response,
  env: EnvBindings,
  rawBody?: string,
): Promise<void> {
  if (!isRequestCacheable(request)) return;
  try {
    const { url } = await digestRequestKey(request, rawBody);
    const parsedTtl = Number.parseInt(env.CACHE_TTL_SECONDS || "", 10);
    const ttl = Number.isFinite(parsedTtl) && parsedTtl > 0 ? parsedTtl : DEFAULT_CACHE_TTL_SEC;
    const body = await response.text();
    const entry = new Response(body, {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": `public, max-age=${ttl}`,
        "X-Cache": "MISS",
      },
    });
    await caches.default.put(new Request(url), entry);
  } catch {
    // Cache failures are non-fatal on the request path.
  }
}
