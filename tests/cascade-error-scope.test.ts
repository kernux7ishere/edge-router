import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { classifyUpstreamFailure, secondsUntilPacificMidnight } from "@/routing/errorScope";
import { dispatchWithCascade } from "@/routing/cascade";
import { __resetKeyPoolStateForTests } from "@/routing/keyPool";

describe("classifyUpstreamFailure", () => {
  it("429 daily quota cools down (key, model) pair until Pacific midnight", () => {
    const at = Date.parse("2026-10-09T19:00:00Z"); // 12:00 PDT
    const f = classifyUpstreamFailure(429, '{"quotaId":"GenerateRequestsPerDayPerProjectPerModel-FreeTier"}', at);
    expect(f.scope).toBe("quota");
    expect(f.cooldownSec).toBe(12 * 3600);
  });

  it("429 per-minute rate limit applies short cooldown to (key, model) pair", () => {
    const f = classifyUpstreamFailure(429, "Resource has been exhausted (requests per minute)");
    expect(f).toMatchObject({ scope: "quota", cooldownSec: 60 });
  });

  it("401/402 penalize only the key", () => {
    for (const s of [401, 402]) {
      expect(classifyUpstreamFailure(s)).toMatchObject({ scope: "key", cooldownSec: 1800 });
    }
  });

  it("403 scopes to the (key, model) pair instead of the whole key", () => {
    expect(classifyUpstreamFailure(403)).toMatchObject({ scope: "quota", cooldownSec: 60 });
  });

  it("403 daily quota cools down the (key, model) pair until Pacific midnight", () => {
    const at = Date.parse("2026-10-09T19:00:00Z"); // 12:00 PDT
    for (const body of [
      '{"error":{"message":"Quota exceeded: per day"}}',
      "You have exceeded your daily limit",
      '{"quotaId":"GenerateRequestsPerDayPerProjectPerModel"}',
    ]) {
      expect(classifyUpstreamFailure(403, body, at)).toMatchObject({
        scope: "quota",
        cooldownSec: 12 * 3600,
      });
    }
  });

  it("404 scopes to (key, model) pair", () => {
    expect(classifyUpstreamFailure(404, "no longer available to new users").scope).toBe("model");
  });

  it("timeout/5xx are transient; 400 is request-scoped", () => {
    for (const s of [408, 500, 502, 503, 504]) expect(classifyUpstreamFailure(s).scope).toBe("transient");
    expect(classifyUpstreamFailure(400).scope).toBe("request");
  });

  it("secondsUntilPacificMidnight", () => {
    expect(secondsUntilPacificMidnight(Date.parse("2026-10-09T07:00:00Z"))).toBe(86400);
    expect(secondsUntilPacificMidnight(Date.parse("2026-10-09T06:59:30Z"))).toBe(60);
  });
});

type Behaviour = (key: string, signal?: AbortSignal) => Promise<Response>;

const ok = () =>
  new Response(
    JSON.stringify({ candidates: [{ content: { parts: [{ text: "OK" }] }, finishReason: "STOP" }] }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
const err = (status: number, body = "{}") =>
  new Response(body, { status, headers: { "Content-Type": "application/json" } });

function mockGemini(behaviour: Behaviour) {
  const calls: string[] = [];
  const fn = vi.fn(async (url: string, init?: RequestInit) => {
    const key = new URL(url).searchParams.get("key") || "";
    calls.push(key);
    return behaviour(key, init?.signal ?? undefined);
  });
  vi.stubGlobal("fetch", fn);
  return calls;
}

const env = (extra: Record<string, string> = {}) => ({ GEMINI_API_KEYS: "AIzaKEY1,AIzaKEY2", ...extra }) as any;
const req = () => ({ model: "gemini/gemini-3.8-flash", messages: [{ role: "user" as const, content: "hi" }] });

describe("dispatchWithCascade — error scope", () => {
  beforeEach(() => __resetKeyPoolStateForTests());
  afterEach(() => vi.unstubAllGlobals());

  it("daily quota on key 1 immediately tries key 2 and keeps key 1 out of rotation for that model", async () => {
    const calls = mockGemini(async (key) =>
      key === "AIzaKEY1"
        ? err(429, '{"error":{"message":"Quota exceeded: GenerateRequestsPerDayPerProjectPerModel"}}')
        : ok()
    );
    const r1 = await dispatchWithCascade(req(), env());
    expect(r1.status).toBe(200);
    expect(calls).toEqual(["AIzaKEY1", "AIzaKEY2"]);

    calls.length = 0;
    const r2 = await dispatchWithCascade(req(), env());
    expect(r2.status).toBe(200);
    expect(calls).toEqual(["AIzaKEY2"]);
  });

  it("quota exhaustion on one model for key 1 does NOT block key 1 for another model", async () => {
    const calls: string[] = [];
    const fn = vi.fn(async (url: string) => {
      const key = new URL(url).searchParams.get("key") || "";
      const model = url.match(/models\/([^:]+):/)?.[1] ?? "";
      calls.push(`${model}@${key}`);
      if (model.includes("3.8") && key === "AIzaKEY1") {
        return err(429, '{"error":{"message":"Quota exceeded: GenerateRequestsPerDayPerProjectPerModel"}}');
      }
      return ok();
    });
    vi.stubGlobal("fetch", fn);

    await dispatchWithCascade(req(), env());
    calls.length = 0;
    const r = await dispatchWithCascade({ ...req(), model: "gemini/gemini-2.5-flash" }, env());
    expect(r.status).toBe(200);
    expect(calls[0]).toMatch(/gemini-2\.5-flash@AIzaKEY1$/);
  });

  it("404 is terminal for the candidate: it is not retried with another key", async () => {
    const calls = mockGemini(async () =>
      err(404, '{"error":{"message":"no longer available to new users"}}')
    );
    const first = await dispatchWithCascade(req(), env());
    // A 404 means the model does not exist upstream; retrying cannot help, so
    // the request fails fast instead of burning attempts on every key.
    expect(first.status).toBe(502);
    expect(calls).toEqual(["AIzaKEY1"]);

    // Only the key that got the 404 is penalised; the next request starts on
    // the next key instead of retrying the dead pair.
    calls.length = 0;
    expect((await dispatchWithCascade(req(), env())).status).toBe(502);
    expect(calls).toEqual(["AIzaKEY2"]);
  });

  it("403 on one model does NOT block the same key for another model", async () => {
    const calls: string[] = [];
    const fn = vi.fn(async (url: string) => {
      const key = new URL(url).searchParams.get("key") || "";
      const model = url.match(/models\/([^:]+):/)?.[1] ?? "";
      calls.push(`${model}@${key}`);
      if (model.includes("3.8") && key === "AIzaKEY1") {
        return err(403, '{"error":{"message":"Model is not available for this account tier"}}');
      }
      return ok();
    });
    vi.stubGlobal("fetch", fn);

    const first = await dispatchWithCascade(req(), env());
    expect(first.status).toBe(200);
    expect(calls).toEqual(["gemini-3.8-flash@AIzaKEY1", "gemini-3.8-flash@AIzaKEY2"]);

    calls.length = 0;
    const second = await dispatchWithCascade({ ...req(), model: "gemini/gemini-2.5-flash" }, env());
    expect(second.status).toBe(200);
    expect(calls[0]).toMatch(/gemini-2\.5-flash@AIzaKEY1$/);
  });

  it("503 transient error does not retry the same candidate with another key", async () => {
    const calls = mockGemini(async () => err(503, '{"error":{"message":"high demand"}}'));
    const r = await dispatchWithCascade(req(), env());
    expect(r.status).toBe(502);
    expect(calls).toHaveLength(1);
  });

  it("timeout aborts the underlying fetch signal", async () => {
    let seen: AbortSignal | undefined;
    mockGemini((_key, signal) => {
      seen = signal;
      return new Promise<Response>((_, reject) =>
        signal?.addEventListener("abort", () => reject(new Error("aborted")))
      );
    });
    const r = await dispatchWithCascade(req(), env({ CASCADE_TIMEOUT_MS: "5000" }));
    expect(r.status).toBe(502);
    expect(seen?.aborted).toBe(true);
  }, 15000);
});
