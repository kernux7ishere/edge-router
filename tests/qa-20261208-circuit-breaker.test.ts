import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EnvBindings } from "@/types/provider";
import {
  getCircuitStatus,
  isProviderAvailable,
  recordProviderFailure,
  recordProviderSuccess,
  resetCircuit,
  resetSuccessWriteThrottle,
} from "@/routing/circuitBreaker";

/**
 * QA-ALL 2026-12-08 — P1-C5 circuit breaker regressions.
 */

const TRIP_DURATION_MS = 5 * 60 * 1000;
const HALF_OPEN_AFTER_MS = 2 * 60 * 1000;

function circuitKv() {
  const store = new Map<string, string>();
  const kv = {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
    delete: async (key: string) => {
      store.delete(key);
    },
  } as unknown as KVNamespace;
  return { store, kv };
}

function makeEnv(kv?: KVNamespace): EnvBindings {
  return { AUTH_TOKEN: "x", OMNI_CACHE: kv } as unknown as EnvBindings;
}

function readState(store: Map<string, string>, provider = "groq") {
  const raw = store.get(`circuit:${provider}`);
  return raw ? JSON.parse(raw) : null;
}

async function fail(env: EnvBindings, times: number, provider = "groq") {
  for (let i = 0; i < times; i++) await recordProviderFailure(env, provider);
}

beforeEach(() => {
  resetSuccessWriteThrottle();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-08T10:00:00Z"));
});

afterEach(() => {
  resetSuccessWriteThrottle();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("P1-C5 circuit breaker trip / re-trip", () => {
  it("trips after the threshold and blocks the provider while open", async () => {
    const { store, kv } = circuitKv();
    const env = makeEnv(kv);
    await fail(env, 5);
    expect(readState(store)!.trippedAt).toBeTypeOf("number");
    expect(await isProviderAvailable(env, "groq")).toBe(false);
    expect((await getCircuitStatus(env, "groq")).state).toBe("open");
  });

  it("re-trips a provider that already tripped (no permanent recovery)", async () => {
    const { store, kv } = circuitKv();
    const env = makeEnv(kv);
    await fail(env, 5);
    const firstTrip = readState(store)!.trippedAt;

    // Let the trip expire and fail again: the new failure must restart the trip.
    const later = firstTrip + TRIP_DURATION_MS + 1000;
    vi.setSystemTime(new Date(later));
    await recordProviderFailure(env, "groq");
    const state = readState(store)!;
    expect(state.trippedAt).toBe(later);
    expect(state.trippedAt).not.toBe(firstTrip);
    expect(await isProviderAvailable(env, "groq")).toBe(false);
    expect((await getCircuitStatus(env, "groq")).state).toBe("open");
  });

  it("clears an expired trip on read (recovered-but-stored trip)", async () => {
    const { store, kv } = circuitKv();
    const env = makeEnv(kv);
    await fail(env, 5);
    vi.setSystemTime(Date.now() + TRIP_DURATION_MS + 1);

    const status = await getCircuitStatus(env, "groq");
    expect(status.state).toBe("closed");
    expect(status.trippedAt).toBeNull();
    expect(readState(store)!.trippedAt).toBeNull();
    expect(await isProviderAvailable(env, "groq")).toBe(true);
  });

  it("isProviderAvailable clears an expired trip and serves full traffic", async () => {
    const { store, kv } = circuitKv();
    const env = makeEnv(kv);
    await fail(env, 5);
    vi.setSystemTime(Date.now() + TRIP_DURATION_MS + 1);
    expect(await isProviderAvailable(env, "groq")).toBe(true);
    expect(readState(store)!.trippedAt).toBeNull();
  });

  it("half-open state admits only a fraction of probes", async () => {
    const { kv } = circuitKv();
    const env = makeEnv(kv);
    await fail(env, 5);
    vi.setSystemTime(Date.now() + HALF_OPEN_AFTER_MS + 1);
    expect((await getCircuitStatus(env, "groq")).state).toBe("half-open");
    const calls = await Promise.all(Array.from({ length: 200 }, () => isProviderAvailable(env, "groq")));
    const allowed = calls.filter(Boolean).length;
    expect(allowed).toBeGreaterThan(0);
    expect(allowed).toBeLessThan(200);
  });

  it("a success clears a stored trip immediately (throttle never skips a trip)", async () => {
    const { store, kv } = circuitKv();
    const env = makeEnv(kv);
    recordProviderSuccess(env, "groq"); // seeds the per-isolate write throttle
    await fail(env, 5);
    expect(readState(store)!.trippedAt).toBeTypeOf("number");

    // Still inside SUCCESS_WRITE_MIN_MS: the trip must be cleared anyway.
    await recordProviderSuccess(env, "groq");
    expect(readState(store)!.trippedAt).toBeNull();
    expect(readState(store)!.failures).toBe(0);
  });

  it("a success without stored state costs no write", async () => {
    const { store, kv } = circuitKv();
    const env = makeEnv(kv);
    await recordProviderSuccess(env, "groq");
    expect(store.size).toBe(0);
  });

  it("resetCircuit drops the trip and the success throttle", async () => {
    const { store, kv } = circuitKv();
    const env = makeEnv(kv);
    await fail(env, 5);
    await resetCircuit(env, "groq");
    expect(store.has("circuit:groq")).toBe(false);
    expect(await isProviderAvailable(env, "groq")).toBe(true);
  });

  it("is lenient without KV (unit environments) and on corrupt state", async () => {
    const { store, kv } = circuitKv();
    store.set("circuit:groq", "{not json");
    expect(await isProviderAvailable(makeEnv(kv), "groq")).toBe(true);
    expect((await getCircuitStatus(makeEnv(kv), "groq")).state).toBe("closed");
    expect(await isProviderAvailable(makeEnv(), "groq")).toBe(true);
  });
});
