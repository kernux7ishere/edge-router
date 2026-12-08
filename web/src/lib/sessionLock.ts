import { setStoredToken } from "./api";

/**
 * Event a page dispatches when it has deliberately invalidated this browser's
 * session (e.g. the KV master token was deleted). `App` clears the token and
 * shows the login gate with the message, instead of letting the next request
 * 401 into the gate as if the session had crashed.
 */
export const SESSION_LOCK_EVENT = "edge-router:locked";

export interface SessionLockDetail {
  /** Shown on the login screen so the user knows why they must sign in. */
  message?: string;
}

/** Shape-checked view of the browser globals used below. */
interface EventTargetLike {
  dispatchEvent?: (event: unknown) => boolean;
}
interface EventCtor {
  new (type: string, init?: { detail?: unknown }): unknown;
}

/**
 * Clear the stored token and ask `App` to lock immediately. Falls back to
 * clearing the token alone (the next 401 locks) when nothing is listening.
 *
 * `globalThis` is used instead of `window`/`CustomEvent` so this module also
 * type-checks in the Workers project (no DOM lib), and is imported by the
 * node-level tests.
 */
export function lockSession(detail: SessionLockDetail = {}): void {
  setStoredToken("");
  const g = globalThis as unknown as {
    window?: EventTargetLike;
    dispatchEvent?: (event: unknown) => boolean;
    CustomEvent?: EventCtor;
  };
  const target: EventTargetLike = g.window ?? g;
  try {
    const Ctor = g.CustomEvent;
    if (Ctor && typeof target.dispatchEvent === "function") {
      target.dispatchEvent(new Ctor(SESSION_LOCK_EVENT, { detail }));
    }
  } catch {
    // Non-browser environment: the cleared token is enough.
  }
}
