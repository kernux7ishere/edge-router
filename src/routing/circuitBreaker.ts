import type { EnvBindings } from "@/types/provider";

/**
 * Circuit breaker per provider using Cloudflare KV.
 * After N consecutive failures, the provider is tripped (skipped) for X minutes.
 */

interface CircuitState {
  failures: number;
  trippedAt: number | null;
  lastFailure: number;
  lastSuccess: number;
}

const FAILURE_THRESHOLD = 5;
const TRIP_DURATION_MS = 5 * 60 * 1000;
const HALF_OPEN_AFTER_MS = 2 * 60 * 1000;
/** Short per-isolate read cache for healthy/tripped circuit states (saves KV reads). */
const CIRCUIT_READ_CACHE_MS = 15_000;

const circuitReadCacheByKv = new WeakMap<object, Map<string, { state: CircuitState; ts: number }>>();
const knownCircuitCaches = new Set<Map<string, { state: CircuitState; ts: number }>>();

function circuitCacheFor(kv: KVNamespace): Map<string, { state: CircuitState; ts: number }> {
  let map = circuitReadCacheByKv.get(kv as unknown as object);
  if (!map) {
    map = new Map();
    circuitReadCacheByKv.set(kv as unknown as object, map);
    knownCircuitCaches.add(map);
  }
  return map;
}

function circuitKey(providerId: string): string {
  return `circuit:${providerId}`;
}

function emptyState(): CircuitState {
  return { failures: 0, trippedAt: null, lastFailure: 0, lastSuccess: 0 };
}

/**
 * P1-C5: a trip that has outlived `TRIP_DURATION_MS` is stale. The stored row
 * is kept (a failure streak may still be real) but treated as closed, and the
 * first read that notices it clears the trip so the provider gets a full fresh
 * window instead of a permanent "last trip" timestamp.
 */
function isTripExpired(state: CircuitState, now: number): boolean {
  return state.trippedAt !== null && now - state.trippedAt >= TRIP_DURATION_MS;
}

function parseState(raw: string | null): CircuitState {
  if (!raw) return emptyState();
  try {
    const parsed = JSON.parse(raw) as Partial<CircuitState>;
    const failures = Number(parsed?.failures);
    const trippedAt = Number(parsed?.trippedAt);
    return {
      failures: Number.isFinite(failures) && failures > 0 ? Math.floor(failures) : 0,
      trippedAt: Number.isFinite(trippedAt) && trippedAt > 0 ? trippedAt : null,
      lastFailure: Number(parsed?.lastFailure) || 0,
      lastSuccess: Number(parsed?.lastSuccess) || 0,
    };
  } catch {
    return emptyState();
  }
}

/** Clears the trip of a state that outlived its window (write only if needed). */
async function clearExpiredTrip(
  kv: KVNamespace,
  providerId: string,
  state: CircuitState,
  now: number,
): Promise<CircuitState> {
  if (!isTripExpired(state, now)) return state;
  const cleared: CircuitState = { ...state, trippedAt: null, failures: 0, lastSuccess: state.lastSuccess || now };
  circuitCacheFor(kv).set(providerId, { state: cleared, ts: now });
  await kv
    .put(circuitKey(providerId), JSON.stringify(cleared), {
      expirationTtl: 3600,
    })
    .catch(() => {});
  return cleared;
}

export async function isProviderAvailable(env: EnvBindings, providerId: string): Promise<boolean> {
  const kv = env.OMNI_CACHE;
  if (!kv) return true;

  try {
    const now = Date.now();
    const cache = circuitCacheFor(kv);
    const cached = cache.get(providerId);
    let state: CircuitState;
    if (cached && now - cached.ts < CIRCUIT_READ_CACHE_MS) {
      state = cached.state;
    } else {
      const raw = await kv.get(circuitKey(providerId));
      state = parseState(raw);
      cache.set(providerId, { state, ts: now });
    }

    if (!state.trippedAt) return true;
    if (isTripExpired(state, now)) {
      state = await clearExpiredTrip(kv, providerId, state, now);
      if (!state.trippedAt) return true;
    }

    const elapsed = now - state.trippedAt;
    if (elapsed < HALF_OPEN_AFTER_MS) return false;
    if (elapsed < TRIP_DURATION_MS) return Math.random() < 0.2;
    return true;
  } catch {
    return true;
  }
}

export async function recordProviderFailure(
  env: EnvBindings,
  providerId: string,
  ctx?: ExecutionContext
): Promise<void> {
  const kv = env.OMNI_CACHE;
  if (!kv) return;
  // A real failure immediately invalidates the healthy-success throttle so the
  // next success is guaranteed to clear any stored failure streak or trip.
  lastSuccessWrite.delete(providerId);

  const update = async () => {
    try {
      const raw = await kv.get(circuitKey(providerId));
      const state: CircuitState = parseState(raw);
      const now = Date.now();

      state.failures += 1;
      state.lastFailure = now;

      if (state.failures >= FAILURE_THRESHOLD) {
        if (state.trippedAt !== null) {
          // P1-C5: new failures on a provider that already tripped (half-open
          // probe or an expired window) restart the trip instead of leaving a
          // stale timestamp that never re-opens the circuit.
          state.trippedAt = now;
          console.warn(`Circuit breaker RE-TRIPPED for provider: ${providerId}`);
        } else {
          state.trippedAt = now;
          console.warn(`Circuit breaker TRIPPED for provider: ${providerId}`);
        }
      }

      circuitCacheFor(kv).set(providerId, { state, ts: now });
      await kv.put(circuitKey(providerId), JSON.stringify(state), { expirationTtl: 3600 });
    } catch {}
  };

  if (ctx) ctx.waitUntil(update());
  else await update();
}

/** Every `recordProviderSuccess` used to cost a KV write per request. */
const SUCCESS_WRITE_MIN_MS = 60_000;
const lastSuccessWrite = new Map<string, number>();

/**
 * Resets the failure streak after a success — **without a KV write** unless a
 * failure streak actually exists. A healthy provider therefore costs zero
 * writes per request (the Free plan allows 1,000/day for everything, and the
 * circuit is lazily `failures = 0` when no state is stored). Reads are
 * throttled per provider/isolate as well (one every `SUCCESS_WRITE_MIN_MS`)
 * whenever this isolate has seen no failures since the last clean check.
 *
 * P1-C5: `recordProviderFailure` immediately clears `lastSuccessWrite`, so a
 * stored failure streak or live trip is always cleared on the next success.
 */
export async function recordProviderSuccess(
  env: EnvBindings,
  providerId: string,
  ctx?: ExecutionContext
): Promise<void> {
  const kv = env.OMNI_CACHE;
  if (!kv) return;
  const now = Date.now();
  const cached = circuitCacheFor(kv).get(providerId);
  const cachedDirty = Boolean(cached && (cached.state.failures > 0 || cached.state.trippedAt !== null));
  const throttled = !cachedDirty && now - (lastSuccessWrite.get(providerId) ?? 0) < SUCCESS_WRITE_MIN_MS;
  if (throttled) return;

  const update = async () => {
    try {
      // Nothing stored = no failure streak: keep it that way (no write).
      // A non-zero streak or a trip is always cleared: closing a stored trip is
      // never a no-op, and a provider that answers must stop being skipped.
      const raw = await kv.get(circuitKey(providerId));
      if (!raw) {
        // No stored state: nothing to clear.
        circuitCacheFor(kv).set(providerId, { state: emptyState(), ts: now });
        lastSuccessWrite.set(providerId, now);
        return;
      }
      const previous = parseState(raw);
      if (!previous.failures && !previous.trippedAt) {
        circuitCacheFor(kv).set(providerId, { state: previous, ts: now });
        lastSuccessWrite.set(providerId, now);
        return;
      }
      const healthy: CircuitState = { failures: 0, trippedAt: null, lastFailure: 0, lastSuccess: now };
      circuitCacheFor(kv).set(providerId, { state: healthy, ts: now });
      await kv.put(circuitKey(providerId), JSON.stringify(healthy), { expirationTtl: 3600 });
      lastSuccessWrite.set(providerId, now);
    } catch {}
  };

  if (ctx) ctx.waitUntil(update());
  else await update();
}

/** Clears the per-isolate success-write throttle and read cache (tests / admin reset). */
export function resetSuccessWriteThrottle(): void {
  lastSuccessWrite.clear();
  for (const map of knownCircuitCaches) map.clear();
}

export async function resetCircuit(env: EnvBindings, providerId: string): Promise<void> {
  const kv = env.OMNI_CACHE;
  if (!kv) return;
  lastSuccessWrite.delete(providerId);
  circuitCacheFor(kv).delete(providerId);
  await kv.delete(circuitKey(providerId)).catch(() => {});
}

export async function getCircuitStatus(
  env: EnvBindings,
  providerId: string
): Promise<{ state: "closed" | "open" | "half-open"; failures: number; trippedAt: number | null }> {
  const kv = env.OMNI_CACHE;
  if (!kv) return { state: "closed", failures: 0, trippedAt: null };

  try {
    const raw = await kv.get(circuitKey(providerId));
    if (!raw) return { state: "closed", failures: 0, trippedAt: null };

    const now = Date.now();
    // P1-C5: a recovered-but-stored trip used to be reported (and kept) as
    // "closed" forever; clear it on read so the dashboard row is truthful.
    const circuit = await clearExpiredTrip(kv, providerId, parseState(raw), now);
    if (!circuit.trippedAt) {
      return { state: "closed", failures: circuit.failures, trippedAt: null };
    }

    const elapsed = now - circuit.trippedAt;
    if (elapsed >= HALF_OPEN_AFTER_MS) {
      return { state: "half-open", failures: circuit.failures, trippedAt: circuit.trippedAt };
    }
    return { state: "open", failures: circuit.failures, trippedAt: circuit.trippedAt };
  } catch {
    return { state: "closed", failures: 0, trippedAt: null };
  }
}
