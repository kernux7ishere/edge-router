// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Browser `apiFetch` timeout + the dashboard boot check.
 *
 * A stalled `/api/admin/config` on a slow mobile link used to leave the app on
 * a spinner forever (no timeout, no error, no retry). Every API call now has a
 * hard timeout that surfaces as an `ApiError`, and the boot check falls back to
 * a visible error with Retry.
 */

// Dynamic import so `vi.resetModules()` between suites gives a fresh `api.ts`
// (the stored token lives in module scope).
async function loadApi() {
  return (await import("@web/lib/api")) as typeof import("@web/lib/api");
}

function hangingFetch() {
  // Never resolves; only the abort signal can end it (like a stalled network).
  return vi.fn(
    (_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("The operation was aborted.", "AbortError"));
        });
      }),
  );
}

describe("apiFetch timeout", () => {
  beforeEach(() => {
    vi.resetModules();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("rejects with a readable ApiError when the request hangs (fake timers)", async () => {
    const api = await loadApi();
    vi.stubGlobal("fetch", hangingFetch());
    vi.useFakeTimers();
    try {
      const pending = api.apiFetch("/api/admin/config");
      const assertion = expect(pending).rejects.toMatchObject({
        name: "Error",
        status: api.API_TIMEOUT_STATUS,
      });
      await vi.advanceTimersByTimeAsync(api.API_TIMEOUT_MS + 10);
      await assertion;
      await expect(pending.catch((e: unknown) => String((e as Error).message))).resolves.toContain("timed out");
    } finally {
      vi.useRealTimers();
    }
  });

  it("still resolves fast responses unchanged", async () => {
    const api = await loadApi();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ ok: true, hasKV: true }), { status: 200, headers: { "Content-Type": "application/json" } })),
    );
    await expect(api.apiFetch("/api/admin/config")).resolves.toEqual({ ok: true, hasKV: true });
  });

  it("keeps HTTP errors as ApiError with their status", async () => {
    const api = await loadApi();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: { message: "nope" } }), { status: 403, headers: { "Content-Type": "application/json" } })),
    );
    await expect(api.apiFetch("/api/admin/config")).rejects.toMatchObject({ status: 403, message: "nope" });
  });

  it("honours an explicit signal override and can opt out of the timeout", async () => {
    const api = await loadApi();
    const inner = new AbortController();
    const fetchMock = vi.fn(async (_i: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.signal).toBe(inner.signal);
      return new Response("{}", { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    await api.apiFetch("/x", { signal: inner.signal });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("dashboard boot never gets stuck on the spinner", () => {
  const flush = async (rounds = 20) => {
    for (let i = 0; i < rounds; i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
    }
  };
  let App: (typeof import("@web/App"))["default"];
  let act: (typeof import("react"))["act"];
  let createRoot: (typeof import("react-dom/client"))["createRoot"];
  let createElement: (typeof import("react"))["createElement"];

  beforeEach(async () => {
    vi.resetModules();
    ({ act, createElement } = await import("react"));
    ({ createRoot } = await import("react-dom/client"));
    App = (await import("@web/App")).default;
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: (query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }),
    });
    localStorage.setItem("edge_router_token", "master-token");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
    document.body.innerHTML = "";
  });

  it("a hanging /config ends on an error screen with Retry (not a forever spinner)", async () => {
    // Hang until the api timeout aborts, exactly like a stalled link.
    vi.stubGlobal("fetch", hangingFetch());
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    act(() => {
      root.render(createElement(App));
    });
    await vi.waitFor(
      () => {
        // P2-22: an 8s abort must be labelled as a timeout, not a generic error.
        expect(host.textContent).toContain("The server took too long to answer");
      },
      { timeout: 15_000, interval: 50 },
    );
    expect(host.textContent).toContain("Retry");
    // The token survives a transient failure so Retry needs no retyping.
    expect(localStorage.getItem("edge_router_token")).toBe("master-token");
    await flush(2);
    act(() => root.unmount());
  }, 20_000);

  it("a good response renders the dashboard as before", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        const body = url.includes("/antigravity/status")
          ? { configured: false, accounts: [] }
          : url.includes("/search/config")
            ? { activeProvider: "auto", order: [], engines: [], example: null }
            : { hasKV: true, hasAI: true, providers: [], providerStates: {}, modelStates: {}, combos: {}, virtualKeys: {} };
        return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
      }),
    );
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    act(() => {
      root.render(createElement(App));
    });
    await vi.waitFor(
      () => {
        expect(host.textContent).not.toContain("The server took too long to answer");
        expect(host.textContent).not.toContain("Could not reach the dashboard");
        expect(host.innerHTML.length).toBeGreaterThan(200);
      },
      { timeout: 10_000, interval: 50 },
    );
    act(() => root.unmount());
  }, 15_000);
});

describe("NDJSON stream watchdog", () => {
  beforeEach(() => vi.resetModules());
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("delivers lines as they arrive", async () => {
    const api = await loadApi();
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        const enc = new TextEncoder();
        c.enqueue(enc.encode('{"type":"start","total":1}\n'));
        c.enqueue(enc.encode('{"type":"result","result":{"model":"m"}}\n'));
        c.close();
      },
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 200, headers: { "Content-Type": "application/x-ndjson" } })));
    const seen: unknown[] = [];
    await api.apiFetchNdjson("/api/admin/providers/x/test-models", { method: "POST" }, (item) => seen.push(item));
    expect(seen).toHaveLength(2);
  });

  it("aborts when the stream goes silent (idle gap, not total time)", async () => {
    const api = await loadApi();
    // First line, then silence: the reader never resolves again.
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        pulls += 1;
        if (pulls === 1) c.enqueue(new TextEncoder().encode('{"type":"start"}\n'));
        // else: hang, as a dead worker would
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_u: RequestInfo | URL, init?: RequestInit) => {
        init?.signal?.addEventListener("abort", () => {});
        return new Response(body, { status: 200, headers: { "Content-Type": "application/x-ndjson" } });
      }),
    );
    vi.useFakeTimers();
    const seen: unknown[] = [];
    const pending = api.apiFetchNdjson("/x", { method: "POST" }, (i) => seen.push(i));
    const assertion = expect(pending).rejects.toMatchObject({ status: api.API_TIMEOUT_STATUS });
    await vi.advanceTimersByTimeAsync(api.API_STREAM_IDLE_TIMEOUT_MS + 100);
    await assertion;
    expect((await pending.catch((e: unknown) => String((e as Error).message)))).toContain("stalled");
    expect(seen).toHaveLength(1);
  });
});
