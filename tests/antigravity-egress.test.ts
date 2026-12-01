import { describe, expect, it, vi } from "vitest";
import {
  AGY_PROXY_HEADER,
  antigravityFetch,
  resolveAntigravityEgress,
  selectAntigravityProxy,
} from "@/config/antigravityEgress";
import { encodeRelayProxy } from "@/config/upstreamProxy";
import { executeAntigravityRequest } from "@/adapters/antigravity";
import { getValidAntigravityAccessToken, exchangeAntigravityCode, refreshAntigravityToken } from "@/oauth/antigravity";
import type { EnvBindings } from "@/types/provider";
import { parseProxyUrl } from "../workers/agy-egress/http";

interface EgressCall {
  url: string;
  headers: Headers;
  body: string;
}

function stubEgress(
  responseFactory: (url: string) => Response
): { fetcher: Fetcher; calls: EgressCall[] } {
  const calls: EgressCall[] = [];
  const fetcher = {
    fetch: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = init?.body;
      const url = String(input);
      calls.push({
        url,
        headers: new Headers(init?.headers || {}),
        body:
          typeof body === "string"
            ? body
            : body instanceof URLSearchParams
              ? body.toString()
              : "",
      });
      return responseFactory(url);
    }),
  } as unknown as Fetcher;
  return { fetcher, calls };
}

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

const PROXY = "http://user:pass@203.0.113.10:8080";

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
  it("routes through the AGY_EGRESS binding and passes the proxy header", async () => {
    const { fetcher, calls } = stubEgress(() => jsonResponse({ ok: true }));
    const env = { AGY_EGRESS: fetcher } as EnvBindings;

    await antigravityFetch("https://daily-cloudcode-pa.googleapis.com/x", {}, {
      env,
      upstreamProxyUrl: PROXY,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://daily-cloudcode-pa.googleapis.com/x");
    expect(calls[0].headers.get(AGY_PROXY_HEADER)).toBe(encodeRelayProxy(PROXY));
  });

  it("prefers a manual relay over the service binding", async () => {
    const { fetcher, calls } = stubEgress(() => jsonResponse({ ok: true }));
    const env = { AGY_EGRESS: fetcher } as EnvBindings;
    const relayCalls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        relayCalls.push(String(input));
        return jsonResponse({ ok: true });
      })
    );

    await antigravityFetch("https://daily-cloudcode-pa.googleapis.com/x", {}, {
      env,
      relayUrl: "https://relay.test/?url={url}",
      upstreamProxyUrl: PROXY,
    });

    expect(calls).toHaveLength(0);
    expect(relayCalls).toHaveLength(1);
    expect(relayCalls[0]).toContain("https://relay.test/?url=");
    vi.unstubAllGlobals();
  });

  it("fails closed when a proxy is set but the binding is missing", async () => {
    await expect(
      antigravityFetch("https://daily-cloudcode-pa.googleapis.com/x", {}, {
        env: {} as EnvBindings,
        upstreamProxyUrl: PROXY,
      })
    ).rejects.toThrow(/AGY_EGRESS/);
  });
});

describe("Antigravity request fingerprint", () => {
  it("adds userAgent, requestId, sessionId and the Antigravity identity", async () => {
    const { fetcher, calls } = stubEgress(() =>
      jsonResponse({
        response: {
          candidates: [{ content: { parts: [{ text: "ok" }] } }],
        },
      })
    );
    const env = { AGY_EGRESS: fetcher } as EnvBindings;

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
      { env, upstreamProxyUrl: PROXY }
    );

    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(
      "https://daily-cloudcode-pa.googleapis.com/v1internal:generateContent"
    );
    expect(calls[0].headers.get(AGY_PROXY_HEADER)).toBe(encodeRelayProxy(PROXY));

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
    const { fetcher, calls } = stubEgress(() =>
      jsonResponse({ access_token: "new-token", expires_in: 3600 })
    );
    const env = { AGY_EGRESS: fetcher } as EnvBindings;

    const result = await refreshAntigravityToken(
      "refresh-token",
      "client-id",
      "client-secret",
      { env, upstreamProxyUrl: PROXY }
    );

    expect(result.access_token).toBe("new-token");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://oauth2.googleapis.com/token");
    expect(calls[0].body).toContain("grant_type=refresh_token");
    expect(calls[0].headers.get(AGY_PROXY_HEADER)).toBe(encodeRelayProxy(PROXY));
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

  it("refreshes and discovers projects through the sticky proxy without an explicit egress", async () => {
    const { fetcher, calls } = stubEgress((url) =>
      url.includes("loadCodeAssist")
        ? jsonResponse({ cloudaicompanionProject: "real-project" })
        : jsonResponse({ access_token: "tok", expires_in: 3600 })
    );
    const env = {
      AGY_EGRESS: fetcher,
      AGY_PROXY_URLS: PROXY,
      ANTIGRAVITY_CLIENT_ID: "client-id",
      ANTIGRAVITY_CLIENT_SECRET: "client-secret",
    } as unknown as EnvBindings;

    const result = await getValidAntigravityAccessToken(env, { apiKey: "refresh-token" });

    expect(result).toEqual({ accessToken: "tok", projectId: "real-project" });
    expect(calls.map((call) => call.url)).toEqual([
      "https://oauth2.googleapis.com/token",
      "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist",
    ]);
    for (const call of calls) {
      expect(call.headers.get(AGY_PROXY_HEADER)).toBe(encodeRelayProxy(PROXY));
    }
  });
});

describe("Antigravity code exchange egress", () => {
  it("exchanges the code, discovers the project and reads the email through one proxy", async () => {
    const { fetcher, calls } = stubEgress((url) => {
      if (url.includes("/token")) {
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
    const env = { AGY_EGRESS: fetcher } as EnvBindings;

    const tokens = await exchangeAntigravityCode(
      "auth-code",
      "http://127.0.0.1:443/callback",
      "client-id",
      "client-secret",
      { env, upstreamProxyUrl: PROXY }
    );

    expect(tokens.refresh_token).toBe("rt");
    expect(tokens.project_id).toBe("proj");
    expect(tokens.email).toBe("user@example.com");
    expect(calls.map((call) => call.url)).toEqual([
      "https://oauth2.googleapis.com/token",
      "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist",
      "https://www.googleapis.com/oauth2/v1/userinfo",
    ]);
    // The redirect_uri must match the one used at authorize time.
    expect(calls[0].body).toContain(
      `redirect_uri=${encodeURIComponent("http://127.0.0.1:443/callback")}`
    );
    for (const call of calls) {
      expect(call.headers.get(AGY_PROXY_HEADER)).toBe(encodeRelayProxy(PROXY));
    }
  });
});

describe("agy-egress proxy parsing", () => {
  it("parses http and socks5 proxies", () => {
    expect(parseProxyUrl("http://user:pass@203.0.113.10:8080")).toMatchObject({
      protocol: "http",
      hostname: "203.0.113.10",
      port: 8080,
      username: "user",
      password: "pass",
    });
    expect(parseProxyUrl("socks5h://203.0.113.20:1080")).toMatchObject({
      protocol: "socks5h",
      hostname: "203.0.113.20",
      port: 1080,
    });
  });

  it("rejects https proxies because Workers cannot nest TLS", () => {
    expect(() => parseProxyUrl("https://proxy.example.com:443")).toThrow(/HTTPS proxies/);
  });
});
