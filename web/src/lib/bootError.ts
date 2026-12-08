/**
 * Classify a failed boot `/api/admin/config` request so the error screen can
 * say what actually happened (P2-22). The headline used to hardcode
 * "(8s timeout)" for every failure, including 5xx and offline.
 *
 * Kept framework-free so it can be unit-tested in node without a DOM.
 */
export type BootErrorKind = "timeout" | "network" | "server" | "default";

interface HttpErrorLike {
  name?: string;
  status?: number;
  message?: string;
}

const TIMEOUT_RE = /timed? ?out|timeout/i;

export function classifyBootError(err: unknown): BootErrorKind {
  if (err && typeof err === "object") {
    const e = err as HttpErrorLike;
    const message = typeof e.message === "string" ? e.message : "";
    // `fetchWithTimeout` surfaces an abort as an ApiError with status 0.
    if (e.status === 0 && (e.name === "ApiError" || TIMEOUT_RE.test(message))) {
      return "timeout";
    }
    if (typeof e.status === "number" && e.status >= 500) return "server";
    if (e.name === "TypeError") return "network";
    if (TIMEOUT_RE.test(message)) return "timeout";
    if (typeof e.status === "number" && e.status >= 400) return "default";
  }
  return "default";
}
