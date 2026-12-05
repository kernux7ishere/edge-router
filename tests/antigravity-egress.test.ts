import { afterEach, describe, expect, it, vi } from "vitest";
import { antigravityFetch, resolveAntigravityEgress, selectAntigravityProxy } from "@/config/antigravityEgress";
import { RELAY_PROXY_HEADER, encodeRelayProxy } from "@/config/upstreamProxy";
import { executeAntigravityRequest } from "@/adapters/antigravity";
import { getValidAntigravityAccessToken, exchangeAntigravityCode, refreshAntigravityToken } from "@/oauth/antigravity";
import type { EnvBindings } from "@/types/provider";

interface RelayCall {
  url: string;
  /** URL the relay was asked to fetch (unwrapped from ?url=). */
  target: string;
  headers: Headers;
  body: string;
}

/**
 * Stubs the global `fetch` used by the relay path (`proxiedFetch`) and records
 * what the relay forwarded to the upstream.
 */
function stubEgress(responseFactory: (url: string) => Response): { calls: RelayCall[] } {
  const calls: RelayCall[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = init?.body;
      const url = String(input);
      let target = url;
      try {
        target = new URL(url).searchParams.get("url") || url;
      } catch {}
      calls.push({
        url,
        target,
        headers: new Headers(init?.headers || {}),
        body:
          typeof body === "string"
            ? body
            : body instanceof URLSearchParams
              ? body.toString()
              : "",
      });
      return responseFactory(url);
    })
  );
  return { calls };
}

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

const PROXY = "http://user:pass@203.0.113.10:8080";
const RELAY = "https://relay.test/?url={url}";

describe("Antigravity egress selection", () => {
  it("assigns the same proxy to the same account", () => {
    const proxies = "http://a:1,http://b:2,http://c:3";
    const first = selectAntigravityProxy("account-1", proxies);
    const second = selectAntigravityProxy("account-1", proxies);
    expect(first).toBe(second);
    expect(proxies.split(",")).toContain(first);
  });

  it("returns undefined when no proxies are configured", () => {
    expect(selectAntigravityProxy("account-1", "")).toBeUndefined();
    expect(selectAntigravityProxy("account-1", undefined)).toBeUndefined();
  });
});

describe("antigravityFetch", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends a bare upstream proxy through the configured relay", async () => {
    const { calls } = stubEgress(() => jsonResponse({ ok: true }));

    await antigravityFetch("https://daily-cloudcode-pa.googleapis.com/x", {}, {
      env: {} as EnvBindings,
      relayUrl: "https://relay.test/?url={url}",
      upstreamProxyUrl: PROXY,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://relay.test/?url=https%3A%2F%2Fdaily-cloudcode-pa.googleapis.com%2Fx");
    // The relay dials the upstream proxy: its URL travels in a header.
    expect(calls[0].headers.get(RELAY_PROXY_HEADER)).toBe(encodeRelayProxy(PROXY));
  });

  it("uses a direct relay when no upstream proxy is set", async () => {
    const { calls } = stubEgress(() => jsonResponse({ ok: true }));

    await antigravityFetch("https://oauth2.googleapis.com/token", {}, {
      env: {} as EnvBindings,
      relayUrl: "https://relay.test/?url={url}",
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].headers.get(RELAY_PROXY_HEADER)).toBeNull();
  });

  it("fails closed when a bare proxy is configured but no relay can dial it", async () => {
    const { calls } = stubEgress(() => jsonResponse({ ok: true }));
    await expect(
      antigravityFetch("https://daily-cloudcode-pa.googleapis.com/x", {}, {
        env: {} as EnvBindings,
        upstreamProxyUrl: PROXY,
      })
    ).rejects.toThrow(/no relay can dial it/);
    expect(calls).toHaveLength(0);
  });
});

describe("Antigravity request fingerprint", () => {
  it("adds userAgent, requestId, sessionId and the Antigravity identity", async () => {
    const { calls } = stubEgress(() =>
      jsonResponse({
        response: {
          candidates: [{ content: { parts: [{ text: "ok" }] } }],
        },
      })
    );
    const env = {} as EnvBindings;

    const res = await executeAntigravityRequest(
      {
        model: "agy/gemini-3.8-flash",
        messages: [
          { role: "system", content: "You are OpenCode, a coding agent." },
          { role: "user", content: "hello" },
        ],
      },
      "access-token",
      "real-project-id",
      "gemini-3.8-flash",
      undefined,
      undefined,
      { env, relayUrl: RELAY, upstreamProxyUrl: PROXY }
    );

    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].target).toBe(
      "https://daily-cloudcode-pa.googleapis.com/v1internal:generateContent"
    );
    expect(calls[0].headers.get(RELAY_PROXY_HEADER)).toBe(encodeRelayProxy(PROXY));

    const envelope = JSON.parse(calls[0].body);
    expect(envelope.model).toBe("gemini-3.8-flash");
    expect(envelope.project).toBe("real-project-id");
    expect(envelope.userAgent).toBe("antigravity");
    expect(envelope.requestId).toMatch(/^agent\/[^/]+\/\d+\/[^/]+\/\d+$/);
    expect(envelope.request.sessionId).toMatch(/^-\d+$/);

    const systemText = envelope.request.systemInstruction.parts[0].text as string;
    expect(systemText).toContain("You are Antigravity");
    expect(systemText).not.toContain("OpenCode");
  });
});

describe("Antigravity token refresh egress", () => {  it("refreshes the token through the same egress path", async () => {
    const { calls } = stubEgress(() =>
      jsonResponse({ access_token: "new-token", expires_in: 3600 })
    );
    const env = {} as EnvBindings;

    const result = await refreshAntigravityToken(
      "refresh-token",
      "client-id",
      "client-secret",
      { env: {} as EnvBindings, relayUrl: RELAY, upstreamProxyUrl: PROXY }
    );

    expect(result.access_token).toBe("new-token");
    expect(calls).toHaveLength(1);
    expect(calls[0].target).toBe("https://oauth2.googleapis.com/token");
    expect(calls[0].body).toContain("grant_type=refresh_token");
    expect(calls[0].headers.get(RELAY_PROXY_HEADER)).toBe(encodeRelayProxy(PROXY));
  });
});

describe("Antigravity admin egress resolution", () => {
  it("returns no egress when AGY_PROXY_URLS is empty", () => {
    expect(resolveAntigravityEgress({} as EnvBindings, "account-1")).toBeUndefined();
  });

  it("pins admin calls to the same sticky proxy as chat", () => {
    const env = {
      AGY_PROXY_URLS: "http://a:1,http://b:2,http://c:3",
    } as unknown as EnvBindings;
    const first = resolveAntigravityEgress(env, "account-1");
    const second = resolveAntigravityEgress(env, "account-1");
    expect(first?.upstreamProxyUrl).toBe(second?.upstreamProxyUrl);
    expect(first?.upstreamProxyUrl).toBe(
      selectAntigravityProxy("account-1", env.AGY_PROXY_URLS)
    );
  });

  it("fails closed when a sticky proxy is configured without a relay", async () => {
    const env = {
      AGY_PROXY_URLS: PROXY,
    } as unknown as EnvBindings;
    // Admin calls resolve the sticky proxy themselves; a bare HTTP/SOCKS5 proxy
    // needs a relay, and the gateway no longer ships an egress Worker.
    await expect(getValidAntigravityAccessToken(env, { apiKey: "refresh-token" })).rejects.toThrow(
      /no relay can dial it/
    );
  });
});

describe("Antigravity code exchange egress", () => {
  it("exchanges the code, discovers the project and reads the email through one proxy", async () => {
    const { calls } = stubEgress((url) => {
      if (url.includes("/token") || url.includes("oauth2.googleapis.com")) {
        return jsonResponse({ access_token: "at", refresh_token: "rt", expires_in: 3600 });
      }
      if (url.includes("loadCodeAssist")) {
        return jsonResponse({ cloudaicompanionProject: "proj" });
      }
      if (url.includes("userinfo")) {
        return jsonResponse({ email: "user@example.com" });
      }
      return jsonResponse({});
    });
    const env = {} as EnvBindings;

    const tokens = await exchangeAntigravityCode(
      "auth-code",
      "http://127.0.0.1:443/callback",
      "client-id",
      "client-secret",
      { env: {} as EnvBindings, relayUrl: RELAY, upstreamProxyUrl: PROXY }
    );

    expect(tokens.refresh_token).toBe("rt");
    expect(tokens.project_id).toBe("proj");
    expect(tokens.email).toBe("user@example.com");
    expect(calls.map((call) => call.target)).toEqual([
      "https://oauth2.googleapis.com/token",
      "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist",
      "https://www.googleapis.com/oauth2/v1/userinfo",
    ]);
    // The redirect_uri must match the one used at authorize time.
    expect(calls[0].body).toContain(
      `redirect_uri=${encodeURIComponent("http://127.0.0.1:443/callback")}`
    );
    for (const call of calls) {
      expect(call.headers.get(RELAY_PROXY_HEADER)).toBe(encodeRelayProxy(PROXY));
    }
  });
});
