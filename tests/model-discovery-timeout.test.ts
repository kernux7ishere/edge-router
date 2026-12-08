import { afterEach, describe, expect, it, vi } from "vitest";
import { discoverModels } from "@/admin/modelDiscovery";

/**
 * The discovery timer must stay armed until the body has been read: clearing it
 * right after the headers let a stalled body hang the admin sync forever.
 *
 * Each("timer") below is the *real* `setTimeout`, so the code under test gets a
 * genuine timer (and `AbortSignal.timeout` a genuine clock): the real body read
 * is stalled and only the timeout can end the request.
 */

const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const realNow = () => performance.now();

let armed = 0;

/** Headers arrive at once; the body (and the text read) never completes. */
function stallBody() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: any, init?: RequestInit) => {
      const signal = init?.signal;
      const stall = () =>
        new Promise((_resolve, reject) => {
          const onAbort = () => reject(signal!.reason ?? new DOMException("aborted", "AbortError"));
          if (signal?.aborted) return onAbort();
          signal?.addEventListener("abort", onAbort);
        });
      return { ok: true, status: 200, json: stall, text: stall } as unknown as Response;
    }),
  );
}

function trackTimers() {
  armed = 0;
  vi.spyOn(globalThis, "clearTimeout").mockImplementation(((id: any) => {
    if (id != null) armed = Math.max(0, armed - 1);
    realClearTimeout(id);
  }) as any);
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: any, ms?: number, ...args: any[]) => {
    armed += 1;
    return realSetTimeout(
      (...callArgs: any[]) => {
        armed = Math.max(0, armed - 1);
        fn(...callArgs);
      },
      ms,
      ...args,
    );
  }) as any);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const advance = (ms: number) => new Promise((resolve) => realSetTimeout(resolve, ms));

describe("model discovery clears its timer only after the body is read", () => {
  it("openrouter: a stalled body times out instead of hanging", async () => {
    stallBody();
    trackTimers();
    const started = realNow();
    const result = await discoverModels("openrouter", { apiKey: "k" }, 100);
    expect(realNow() - started).toBeLessThan(2_000); // ended by the timeout
    expect(result.source).toBe("catalog");
    // After the body was read (aborted), the timer is released.
    expect(armed).toBe(0);
  });

  it("deepseek: a stalled body times out instead of hanging", async () => {
    stallBody();
    trackTimers();
    const started = realNow();
    const result = await discoverModels("deepseek", { apiKey: "k" }, 100);
    expect(realNow() - started).toBeLessThan(2_000);
    expect(result.source).toBe("catalog");
    expect(armed).toBe(0);
  });

  it("pollinations: a stalled body times out instead of hanging", async () => {
    stallBody();
    trackTimers();
    const started = realNow();
    const result = await discoverModels("pollinations", {}, 100);
    expect(realNow() - started).toBeLessThan(2_000);
    expect(result.source).toBe("catalog");
    expect(armed).toBe(0);
  });

  it("gemini native: a stalled body times out instead of hanging", async () => {
    stallBody();
    trackTimers();
    const started = realNow();
    const result = await discoverModels(
      "gemini",
      { apiKey: "AIza-native", baseUrl: "https://generativelanguage.googleapis.com/v1beta" },
      100,
    );
    expect(realNow() - started).toBeLessThan(2_000);
    expect(result.source).toBe("catalog");
    expect(armed).toBe(0);
  });

  it("generic base URL: a stalled body times out instead of hanging", async () => {
    stallBody();
    trackTimers();
    const started = realNow();
    const result = await discoverModels("river", { apiKey: "k", baseUrl: "https://river.test/v1" }, 100);
    expect(realNow() - started).toBeLessThan(2_000);
    expect(result.source).toBe("catalog");
    expect(armed).toBe(0);
  });

  it("keeps the timer armed while the body is read, then clears it", async () => {
    // Body resolves slightly later than the headers: the timer must still be
    // armed during that read and must be cleared afterwards.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        const json = () =>
          new Promise((resolve) => realSetTimeout(() => resolve({ data: [] }), 20));
        return { ok: true, status: 200, json, text: async () => "{}" } as unknown as Response;
      }),
    );
    trackTimers();
    const pending = discoverModels("openrouter", { apiKey: "k" }, 1000);
    await advance(5);
    expect(armed).toBe(1); // still armed while the body is being read
    const result = await pending;
    expect(armed).toBe(0);
    expect(result.error).toBe("OpenRouter HTTP 200");
  });
});
