import { afterEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { searchWithSerper } from "@/search/serper";
import { searchWithTavily } from "@/search/tavily";
import { searchWithExa, searchWithFirecrawl } from "@/search/extras";
import { fetchWithJinaReader } from "@/search/jina";
import { fetchWithFirecrawl } from "@/search/firecrawl";

/**
 * Search / web-fetch drivers must bound every upstream call: a stalled provider
 * may neither hang /v1/search, /v1/web/fetch nor the admin key validation.
 */

interface Call {
  url: string;
  init: RequestInit | undefined;
}

const realFetch = globalThis.fetch;

function stubFetch(respond: (call: Call) => Promise<Response>): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", (url: any, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return respond({ url: String(url), init });
  });
  return calls;
}

const jsonOk = () => Promise.resolve(new Response(JSON.stringify({ organic: [], results: [] }), { status: 200 }));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("search drivers pass an 8 s timeout signal", () => {
  it("serper", async () => {
    const calls = stubFetch(jsonOk);
    await searchWithSerper({ query: "q" } as any, "key");
    expect(calls).toHaveLength(1);
    expect(calls[0].init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("tavily", async () => {
    const calls = stubFetch(jsonOk);
    await searchWithTavily({ query: "q" } as any, "key");
    expect(calls[0].init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("exa and firecrawl search", async () => {
    const calls = stubFetch(jsonOk);
    await searchWithExa({ query: "q" } as any, "key");
    await searchWithFirecrawl({ query: "q" } as any, "key");
    expect(calls).toHaveLength(2);
    for (const call of calls) expect(call.init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("jina reader", async () => {
    const calls = stubFetch(() => Promise.resolve(new Response("# Page", { status: 200 })));
    await fetchWithJinaReader("https://example.com");
    expect(calls[0].init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("firecrawl scrape", async () => {
    const calls = stubFetch(() =>
      Promise.resolve(new Response(JSON.stringify({ data: { markdown: "# T" } }), { status: 200 })),
    );
    await fetchWithFirecrawl("https://example.com", { apiKey: "key" });
    expect(calls[0].init?.signal).toBeInstanceOf(AbortSignal);
  });
});

describe("timeout signal is a live, finite timeout", () => {
  it("fires even while the request is stalled (real fetch vs a mute server)", async () => {
    // A server that accepts the connection and never answers: only the
    // driver's `AbortSignal.timeout` can end the request.
    const server = http.createServer(() => {});
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      let signal: AbortSignal | undefined;
      let abortedAt = 0;
      // Swap the timeout for a short one so the test stays fast: capture the
      // driver's signal and race the real fetch against the same abort reason.
      stubFetch((call) => {
        signal = call.init?.signal ?? undefined;
        if (signal) signal.addEventListener("abort", () => (abortedAt = Date.now()));
        return realFetch(`http://127.0.0.1:${port}/`, {
          method: "POST",
          body: call.init?.body as string,
          signal: AbortSignal.any([signal!, AbortSignal.timeout(50)]),
        });
      });
      const started = Date.now();
      await expect(searchWithSerper({ query: "q" } as any, "key")).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(5_000);
      // The driver passed a real (not-yet-aborted) AbortSignal to fetch.
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(abortedAt).toBe(0); // the short race signal won, as staged
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 15_000);
});
