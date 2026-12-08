import { afterEach, describe, expect, it, vi } from "vitest";
import { lockSession, SESSION_LOCK_EVENT } from "../web/src/lib/sessionLock";

/**
 * QA P1-18: reverting the KV token must clear the browser's copy so the next
 * request does not 401 into the login screen unannounced.
 */
describe("lockSession", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("clears the stored token and emits the lock event with the message", () => {
    const store = new Map<string, string>([["edge_router_token", "kv-token"]]);
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    });
    const events: CustomEvent<{ message?: string }>[] = [];
    vi.stubGlobal("window", {
      dispatchEvent: (event: Event) => {
        events.push(event as CustomEvent<{ message?: string }>);
        return true;
      },
    });

    lockSession({ message: "Sign in again" });

    expect(store.has("edge_router_token")).toBe(false);
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe(SESSION_LOCK_EVENT);
    expect(events[0].detail.message).toBe("Sign in again");
  });

  it("still clears the token when no window is available", () => {
    const store = new Map<string, string>([["edge_router_token", "kv-token"]]);
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    });
    vi.stubGlobal("window", undefined);

    expect(() => lockSession()).not.toThrow();
    expect(store.has("edge_router_token")).toBe(false);
  });
});
