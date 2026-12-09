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

/**
 * Per-KV short cache of rate-limit keys that already hit their ceiling in the
 * current window (`key -> resetAtMs`). Prevents an abusive burst from burning
 * KV reads/subrequests on every rejected request while the window is full.
 */
const exceededByKv = new WeakMap<object, Map<string, number>>();
function exceededCacheFor(kv: KVNamespace): Map<string, number> {
  let map = exceededByKv.get(kv as unknown as object);
  if (!map) {
    map = new Map();
    exceededByKv.set(kv as unknown as object, map);
  }
  return map;
}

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
  const now = Date.now();
  const windowStart = currentWindow(windowSec);
  const resetAt = (windowStart + windowSec) * 1000;
  const exceeded = exceededCacheFor(kv);
  const blockedUntil = exceeded.get(key);
  if (blockedUntil !== undefined) {
    if (now < blockedUntil) {
      return { allowed: false, remaining: 0, resetAt: blockedUntil, limit };
    }
    exceeded.delete(key);
  }

  const raw = await kv.get(key);
  const count = raw ? parseInt(raw, 10) : 0;

  if (count >= limit) {
    exceeded.set(key, resetAt);
    return { allowed: false, remaining: 0, resetAt, limit };
  }

  // A rejected request changes nothing, so it costs no KV write. An allowed
  // request writes once: the counter moved (including the first one, which
  // creates the key).
  await kv.put(key, String(count + 1), { expirationTtl: windowSec * 2 });
  if (count + 1 >= limit) exceeded.set(key, resetAt);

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

  // Fetched up front: a window the key-enabled check already refused must not
  // consume the shared/global quota as well.
  const windowSec = DEFAULT_WINDOW_SEC;
  const quotaSharingEnabled =
    quotaSharingOverride !== undefined ? quotaSharingOverride : env.ENABLE_QUOTA_SHARING === "true";

  const checkKey = async (): Promise<Response | null> => {
    if (!(principal.kind === "virtual" && principal.rpmLimit && principal.rpmLimit > 0)) return null;
    const window = currentWindow(windowSec);
    const key = kvKey("vk", principal.id, window);
    const result = await checkAndIncrement(kv, key, principal.rpmLimit, windowSec);
    if (!result.allowed) {
      return rateLimitResponse(`Rate limit exceeded (${result.limit} rpm)`, result);
    }
    return null;
  };

  const checkGlobal = async (): Promise<Response | null> => {
    if (!quotaSharingEnabled) return null;
    const maxReq = parseInt(env.QUOTA_MAX_REQUESTS || "", 10) || DEFAULT_MAX_RPM;
    const winSec = parseInt(env.QUOTA_WINDOW_SECONDS || "", 10) || DEFAULT_WINDOW_SEC;
    const scope = principal.kind === "virtual" ? principal.id : "global";
    const window = currentWindow(winSec);
    const key = kvKey("gq", scope, window);
    const result = await checkAndIncrement(kv, key, maxReq, winSec);
    if (!result.allowed) {
      return rateLimitResponse("Global quota exceeded for this window", result);
    }
    return null;
  };

  return (await checkKey()) ?? (await checkGlobal());
}

/**
 * Rate-limit one request **after** its budget was accepted and gives the
 * counter back when the request is refused for a non-admission reason.
 *
 * A request that passes the limiter but then fails pre-flight for anything
 * other than "too many requests" itself (model not resolvable, no provider
 * key, gateway-only fields on a large body) would otherwise burn an RPM
 * without reaching a provider. `checkBudget` already runs first, so a
 * budget-refused request never reaches the limiter.
 */
export async function withRateLimit<R>(
  env: EnvBindings,
  principal: AuthPrincipal,
  quotaSharingOverride: boolean | undefined,
  run: () => Promise<R | Response>,
): Promise<R | Response> {
  const limited = await enforceRateLimit(env, principal, undefined, quotaSharingOverride);
  if (limited) return limited;
  const result = await run();
  if (result instanceof Response && isPreflightRefusal(result.status)) {
    await refundRateLimit(env, principal, quotaSharingOverride).catch(() => {});
  }
  return result;
}

/** Statuses that mean "this request never reached a provider". */
function isPreflightRefusal(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/**
 * Returns one slot to the windows `enforceRateLimit` charged for this request.
 * KV is not atomic, so the counter is decremented read-modify-write; the
 * operation is best effort and never raises.
 */
export async function refundRateLimit(
  env: EnvBindings,
  principal: AuthPrincipal,
  quotaSharingOverride?: boolean,
): Promise<void> {
  const kv = env.OMNI_CACHE;
  if (!kv) return;

  const exceeded = exceededCacheFor(kv);
  const give = async (key: string) => {
    exceeded.delete(key);
    const raw = await kv.get(key);
    const count = raw ? parseInt(raw, 10) : 0;
    if (!Number.isFinite(count) || count <= 0) return;
    // Keep the counter alive for twice its window (the same TTL the limiter
    // uses when it writes the counter).
    await kv.put(key, String(count - 1), { expirationTtl: DEFAULT_WINDOW_SEC * 2 });
  };

  if (principal.kind === "virtual" && principal.rpmLimit && principal.rpmLimit > 0) {
    await give(kvKey("vk", principal.id, currentWindow(DEFAULT_WINDOW_SEC)));
  }
  const quotaSharingEnabled =
    quotaSharingOverride !== undefined ? quotaSharingOverride : env.ENABLE_QUOTA_SHARING === "true";
  if (quotaSharingEnabled) {
    const winSec = parseInt(env.QUOTA_WINDOW_SECONDS || "", 10) || DEFAULT_WINDOW_SEC;
    const scope = principal.kind === "virtual" ? principal.id : "global";
    await give(kvKey("gq", scope, currentWindow(winSec)));
  }
}
