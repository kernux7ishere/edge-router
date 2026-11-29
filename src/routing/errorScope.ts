/**
 * Classifies upstream failures by problem scope so the cascade knows what to
 * penalize and what to try next:
 *
 *  - "key":       invalid or unauthorized key/account (401, 402).
 *                 Cools down the entire key for 30 min.
 *  - "quota":     quota exhausted or access denied for this (key, model) pair (429, 403).
 *                 Only the (key, model) pair enters cooldown; the key keeps serving other models.
 *                 403 is included because Google/Antigravity return it for per-model quota,
 *                 tier restrictions, or policy blocks — not because the key itself is dead.
 *  - "model":     model unavailable for this key (404).
 *                 Blocks the (key, model) pair and tries another key.
 *  - "transient": provider instability (timeout, 5xx, 503).
 *                 Moves directly to the next candidate and counts toward the circuit breaker.
 *  - "request":   request itself was rejected (400, 413, 422). No key is penalized.
 */
export type FailureScope = "key" | "quota" | "model" | "transient" | "request";

export interface FailureClass {
  scope: FailureScope;
  cooldownSec?: number;
  reason: string;
}

const KEY_INVALID_COOLDOWN_SEC = 30 * 60;
const MODEL_UNAVAILABLE_COOLDOWN_SEC = 6 * 60 * 60;
const RATE_LIMIT_MINUTE_COOLDOWN_SEC = 60;

const DAILY_QUOTA_RE = /per[\s_-]?day|perday|daily|\bRPD\b/i;

/** Seconds until next Pacific midnight (Gemini RPD reset). */
export function secondsUntilPacificMidnight(now: number = Date.now()): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(now));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const elapsed = (get("hour") % 24) * 3600 + get("minute") * 60 + get("second");
  return Math.min(86400, Math.max(60, 86400 - elapsed));
}

export function classifyUpstreamFailure(status: number, body = "", now: number = Date.now()): FailureClass {
  const text = body || "";

  if (status === 429) {
    if (DAILY_QUOTA_RE.test(text)) {
      return { scope: "quota", cooldownSec: secondsUntilPacificMidnight(now), reason: "Daily quota exhausted" };
    }
    return { scope: "quota", cooldownSec: RATE_LIMIT_MINUTE_COOLDOWN_SEC, reason: "Rate limit" };
  }
  if (status === 403) {
    if (DAILY_QUOTA_RE.test(text)) {
      return { scope: "quota", cooldownSec: secondsUntilPacificMidnight(now), reason: "Daily quota exhausted" };
    }
    return { scope: "quota", cooldownSec: RATE_LIMIT_MINUTE_COOLDOWN_SEC, reason: "Model access denied" };
  }
  if (status === 401 || status === 402) {
    return { scope: "key", cooldownSec: KEY_INVALID_COOLDOWN_SEC, reason: `Unauthorized key (${status})` };
  }
  if (status === 404) {
    return { scope: "model", cooldownSec: MODEL_UNAVAILABLE_COOLDOWN_SEC, reason: "Model unavailable for this key" };
  }
  if (status === 408 || status >= 500) {
    return { scope: "transient", reason: `Provider instability (${status})` };
  }
  return { scope: "request", reason: `Request rejected (${status})` };
}
