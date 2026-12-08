import type { EnvBindings } from "@/types/provider";
import type { AuthPrincipal } from "@/admin/auth";

/**
 * Rate limiter using Cloudflare KV with TTL-based sliding windows.
 * Supports per-virtual-key RPM limits and global quota sharing.
 *
 * Caveat: KV is eventually consistent, so the read → write counter below is
 * racy across isolate locations — concurrent requests can under- or over-count
 * for a short while. It is a coarse guard, not an exact quota; an exact limiter
 * would need a Durable Object. The window keys carry a TTL so stale counters
 * disappear on their own.
 */

interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetAt: number;
  limit: number;
}

const DEFAULT_WINDOW_SEC = 60;
const DEFAULT_MAX_RPM = 60;

function kvKey(scope: string, id: string, windowStart: number): string {
  return `rl:${scope}:${id}:${windowStart}`;
}

function currentWindow(windowSec: number): number {
  return Math.floor(Date.now() / 1000 / windowSec) * windowSec;
}

async function checkAndIncrement(
  kv: KVNamespace,
  key: string,
  limit: number,
  windowSec: number
): Promise<RateLimitResult> {
  const raw = await kv.get(key);
  const count = raw ? parseInt(raw, 10) : 0;
  const windowStart = currentWindow(windowSec);
  const resetAt = (windowStart + windowSec) * 1000;

  if (count >= limit) {
    return { allowed: false, remaining: 0, resetAt, limit };
  }

  // A rejected request changes nothing, so it costs no KV write. An allowed
  // request writes once: the counter moved (including the first one, which
  // creates the key).
  await kv.put(key, String(count + 1), { expirationTtl: windowSec * 2 });

  return {
    allowed: true,
    remaining: Math.max(0, limit - count - 1),
    resetAt,
    limit,
  };
}

/** 429 with `Retry-After` (seconds until the window resets, at least 1). */
function rateLimitResponse(message: string, result: RateLimitResult): Response {
  const retryAfter = Math.max(1, Math.ceil((result.resetAt - Date.now()) / 1000));
  return Response.json(
    {
      error: {
        message: `${message}; retry in ${retryAfter}s`,
        type: "rate_limit",
        code: "rate_limit_exceeded",
        retry_after: retryAfter,
        limit: result.limit,
        reset_at: Math.floor(result.resetAt / 1000),
      },
    },
    {
      status: 429,
      headers: {
        "Retry-After": String(retryAfter),
        "X-RateLimit-Limit": String(result.limit),
        "X-RateLimit-Remaining": "0",
        "X-RateLimit-Reset": String(Math.floor(result.resetAt / 1000)),
      },
    }
  );
}

export async function enforceRateLimit(
  env: EnvBindings,
  principal: AuthPrincipal,
  _ctx?: ExecutionContext,
  quotaSharingOverride?: boolean
): Promise<Response | null> {
  const kv = env.OMNI_CACHE;
  if (!kv) return null;

  const windowSec = DEFAULT_WINDOW_SEC;

  if (principal.kind === "virtual" && principal.rpmLimit && principal.rpmLimit > 0) {
    const window = currentWindow(windowSec);
    const key = kvKey("vk", principal.id, window);
    const result = await checkAndIncrement(kv, key, principal.rpmLimit, windowSec);
    if (!result.allowed) {
      return rateLimitResponse(`Rate limit exceeded (${result.limit} rpm)`, result);
    }
  }

  const quotaSharingEnabled =
    quotaSharingOverride !== undefined ? quotaSharingOverride : env.ENABLE_QUOTA_SHARING === "true";

  if (quotaSharingEnabled) {
    const maxReq = parseInt(env.QUOTA_MAX_REQUESTS || "", 10) || DEFAULT_MAX_RPM;
    const winSec = parseInt(env.QUOTA_WINDOW_SECONDS || "", 10) || DEFAULT_WINDOW_SEC;
    const scope = principal.kind === "virtual" ? principal.id : "global";
    const window = currentWindow(winSec);
    const key = kvKey("gq", scope, window);
    const result = await checkAndIncrement(kv, key, maxReq, winSec);
    if (!result.allowed) {
      return rateLimitResponse("Global quota exceeded for this window", result);
    }
  }

  return null;
}
