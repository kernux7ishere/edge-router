// Coarse KV-backed fixed-window rate limiter with per-isolate overflow short-circuiting.

import type { EnvBindings } from "@/types/provider";
import type { AuthPrincipal } from "@/admin/auth";

type LimitCheck = {
  allowed: boolean;
  remaining: number;
  resetAt: number;
  limit: number;
};

type WindowSpec = {
  key: string;
  limit: number;
  windowSec: number;
  rejectMessage: string;
};

const DEFAULT_WINDOW_SEC = 60;
const DEFAULT_GLOBAL_RPM = 60;
const MAX_EXCEEDED_ENTRIES = 2048;

const exceededByKv = new WeakMap<object, Map<string, number>>();

function exceededMapFor(kv: KVNamespace): Map<string, number> {
  const ref = kv as unknown as object;
  let map = exceededByKv.get(ref);
  if (!map) {
    map = new Map();
    exceededByKv.set(ref, map);
  }
  return map;
}

function pruneExceeded(map: Map<string, number>, now: number): void {
  if (map.size <= MAX_EXCEEDED_ENTRIES) return;
  for (const [key, until] of map) {
    if (until <= now || map.size > MAX_EXCEEDED_ENTRIES) map.delete(key);
  }
}

function activeWindowStart(windowSec: number, nowMs: number): number {
  return Math.floor(nowMs / 1000 / windowSec) * windowSec;
}

function resolveWindowSpecs(
  env: EnvBindings,
  principal: AuthPrincipal,
  quotaSharingOverride?: boolean,
  nowMs: number = Date.now(),
): WindowSpec[] {
  const specs: WindowSpec[] = [];

  if (principal.kind === "virtual" && principal.rpmLimit && principal.rpmLimit > 0) {
    const win = activeWindowStart(DEFAULT_WINDOW_SEC, nowMs);
    specs.push({
      key: `rl:vk:${principal.id}:${win}`,
      limit: principal.rpmLimit,
      windowSec: DEFAULT_WINDOW_SEC,
      rejectMessage: `Rate limit exceeded (${principal.rpmLimit} rpm)`,
    });
  }

  const quotaEnabled =
    quotaSharingOverride !== undefined ? quotaSharingOverride : env.ENABLE_QUOTA_SHARING === "true";
  if (quotaEnabled) {
    const maxReq = Number.parseInt(env.QUOTA_MAX_REQUESTS || "", 10) || DEFAULT_GLOBAL_RPM;
    const winSec = Number.parseInt(env.QUOTA_WINDOW_SECONDS || "", 10) || DEFAULT_WINDOW_SEC;
    const scope = principal.kind === "virtual" ? principal.id : "global";
    const win = activeWindowStart(winSec, nowMs);
    specs.push({
      key: `rl:gq:${scope}:${win}`,
      limit: maxReq,
      windowSec: winSec,
      rejectMessage: "Global quota exceeded for this window",
    });
  }

  return specs;
}

async function consumeWindowSlot(
  kv: KVNamespace,
  spec: WindowSpec,
  nowMs: number,
): Promise<LimitCheck> {
  const windowStart = activeWindowStart(spec.windowSec, nowMs);
  const resetAt = (windowStart + spec.windowSec) * 1000;
  const exceeded = exceededMapFor(kv);

  const cachedBlockUntil = exceeded.get(spec.key);
  if (cachedBlockUntil !== undefined) {
    if (nowMs < cachedBlockUntil) {
      return { allowed: false, remaining: 0, resetAt: cachedBlockUntil, limit: spec.limit };
    }
    exceeded.delete(spec.key);
  }

  const raw = await kv.get(spec.key);
  const used = raw ? Number.parseInt(raw, 10) || 0 : 0;
  if (used >= spec.limit) {
    exceeded.set(spec.key, resetAt);
    pruneExceeded(exceeded, nowMs);
    return { allowed: false, remaining: 0, resetAt, limit: spec.limit };
  }

  const nextUsed = used + 1;
  await kv.put(spec.key, String(nextUsed), { expirationTtl: spec.windowSec * 2 });
  if (nextUsed >= spec.limit) {
    exceeded.set(spec.key, resetAt);
    pruneExceeded(exceeded, nowMs);
  }

  return {
    allowed: true,
    remaining: Math.max(0, spec.limit - nextUsed),
    resetAt,
    limit: spec.limit,
  };
}

function buildTooManyRequests(message: string, check: LimitCheck): Response {
  const retryAfter = Math.max(1, Math.ceil((check.resetAt - Date.now()) / 1000));
  const resetEpoch = Math.floor(check.resetAt / 1000);
  return Response.json(
    {
      error: {
        message: `${message}; retry in ${retryAfter}s`,
        type: "rate_limit",
        code: "rate_limit_exceeded",
        retry_after: retryAfter,
        limit: check.limit,
        reset_at: resetEpoch,
      },
    },
    {
      status: 429,
      headers: {
        "Retry-After": String(retryAfter),
        "X-RateLimit-Limit": String(check.limit),
        "X-RateLimit-Remaining": "0",
        "X-RateLimit-Reset": String(resetEpoch),
      },
    },
  );
}

export async function enforceRateLimit(
  env: EnvBindings,
  principal: AuthPrincipal,
  _ctx?: ExecutionContext,
  quotaSharingOverride?: boolean,
): Promise<Response | null> {
  const kv = env.OMNI_CACHE;
  if (!kv) return null;

  const nowMs = Date.now();
  const specs = resolveWindowSpecs(env, principal, quotaSharingOverride, nowMs);
  for (let i = 0; i < specs.length; i++) {
    const check = await consumeWindowSlot(kv, specs[i], nowMs);
    if (!check.allowed) return buildTooManyRequests(specs[i].rejectMessage, check);
  }
  return null;
}

function isPreflightClientRefusal(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

export async function withRateLimit<R>(
  env: EnvBindings,
  principal: AuthPrincipal,
  quotaSharingOverride: boolean | undefined,
  run: () => Promise<R | Response>,
): Promise<R | Response> {
  const limited = await enforceRateLimit(env, principal, undefined, quotaSharingOverride);
  if (limited) return limited;

  const outcome = await run();
  if (outcome instanceof Response && isPreflightClientRefusal(outcome.status)) {
    await refundRateLimit(env, principal, quotaSharingOverride).catch(() => {});
  }
  return outcome;
}

export async function refundRateLimit(
  env: EnvBindings,
  principal: AuthPrincipal,
  quotaSharingOverride?: boolean,
): Promise<void> {
  const kv = env.OMNI_CACHE;
  if (!kv) return;

  const exceeded = exceededMapFor(kv);
  const specs = resolveWindowSpecs(env, principal, quotaSharingOverride);
  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i];
    exceeded.delete(spec.key);
    const raw = await kv.get(spec.key);
    const count = raw ? Number.parseInt(raw, 10) : 0;
    if (!Number.isFinite(count) || count <= 0) continue;
    await kv.put(spec.key, String(count - 1), { expirationTtl: spec.windowSec * 2 });
  }
}
