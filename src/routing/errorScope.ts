// Maps upstream HTTP failures to cascade penalty scopes and cooldown durations.

export type FailureScope = "key" | "quota" | "model" | "transient" | "request";

export type FailureClass = {
  scope: FailureScope;
  cooldownSec?: number;
  reason: string;
};

const COOLDOWN_UNAUTHORIZED_SEC = 1800;
const COOLDOWN_MISSING_MODEL_SEC = 21600;
const COOLDOWN_SHORT_LIMIT_SEC = 60;
const DAY_SECONDS = 86400;

const DAILY_LIMIT_PATTERN = /per[\s_-]?day|perday|daily|\bRPD\b/i;

// Cached once per isolate; instantiating Intl.DateTimeFormat per request is expensive on Workers.
const PACIFIC_CLOCK = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles",
  hour12: false,
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

/** Remaining seconds until 00:00 America/Los_Angeles (clamped to [60, 86400]). */
export function secondsUntilPacificMidnight(now: number = Date.now()): number {
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of PACIFIC_CLOCK.formatToParts(new Date(now))) {
    if (part.type === "hour") hour = Number(part.value) % 24;
    else if (part.type === "minute") minute = Number(part.value);
    else if (part.type === "second") second = Number(part.value);
  }
  const secondsToday = hour * 3600 + minute * 60 + second;
  return Math.min(DAY_SECONDS, Math.max(COOLDOWN_SHORT_LIMIT_SEC, DAY_SECONDS - secondsToday));
}

export function classifyUpstreamFailure(
  status: number,
  body = "",
  now: number = Date.now(),
): FailureClass {
  if (status === 429 || status === 403) {
    if (body && DAILY_LIMIT_PATTERN.test(body)) {
      return {
        scope: "quota",
        cooldownSec: secondsUntilPacificMidnight(now),
        reason: "Daily quota exhausted",
      };
    }
    return {
      scope: "quota",
      cooldownSec: COOLDOWN_SHORT_LIMIT_SEC,
      reason: status === 429 ? "Rate limit" : "Model access denied",
    };
  }

  if (status === 401 || status === 402) {
    return {
      scope: "key",
      cooldownSec: COOLDOWN_UNAUTHORIZED_SEC,
      reason: `Unauthorized key (${status})`,
    };
  }

  if (status === 404) {
    return {
      scope: "model",
      cooldownSec: COOLDOWN_MISSING_MODEL_SEC,
      reason: "Model unavailable for this key",
    };
  }

  if (status === 408 || status >= 500) {
    return {
      scope: "transient",
      reason: `Provider instability (${status})`,
    };
  }

  return {
    scope: "request",
    reason: `Request rejected (${status})`,
  };
}
