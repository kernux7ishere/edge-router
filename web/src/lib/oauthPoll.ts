/**
 * Device-code polling policy. A transient network blip / timeout while polling
 * must not throw the user back to "authorize again" on Google, so such errors
 * are retried with backoff and only become terminal after N consecutive ones.
 */
export const POLL_MAX_TRANSIENT_RETRIES = 4;

/** Timeout/network failures carry HTTP status 0 (see `ApiError`). */
export function isTransientPollError(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status;
  if (status === 0) return true;
  if (typeof status === "number") return false;
  // A plain fetch failure (no HttpResponseError wrapper) has no status.
  const name = (err as { name?: unknown } | null)?.name;
  return name === "TypeError" || name === "AbortError" || name === "TimeoutError";
}

/** Delay before the next poll after `consecutiveFailures` transient errors. */
export function pollBackoffMs(baseMs: number, consecutiveFailures: number): number {
  const base = Math.max(1000, baseMs);
  if (consecutiveFailures <= 0) return base;
  return base * Math.min(2 ** (consecutiveFailures - 1), 8);
}

/** Whether another transient poll failure is still worth retrying. */
export function shouldRetryPoll(consecutiveFailures: number): boolean {
  return consecutiveFailures <= POLL_MAX_TRANSIENT_RETRIES;
}
