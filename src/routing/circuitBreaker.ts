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

function circuitKey(providerId: string): string {
  return `circuit:${providerId}`;
}

export async function isProviderAvailable(env: EnvBindings, providerId: string): Promise<boolean> {
  const kv = env.OMNI_CACHE;
  if (!kv) return true;

  try {
    const raw = await kv.get(circuitKey(providerId));
    if (!raw) return true;

    const state: CircuitState = JSON.parse(raw);
    if (!state.trippedAt) return true;

    const elapsed = Date.now() - state.trippedAt;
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

  const update = async () => {
    try {
      const raw = await kv.get(circuitKey(providerId));
      const state: CircuitState = raw
        ? JSON.parse(raw)
        : { failures: 0, trippedAt: null, lastFailure: 0, lastSuccess: 0 };

      state.failures += 1;
      state.lastFailure = Date.now();

      if (state.failures >= FAILURE_THRESHOLD && !state.trippedAt) {
        state.trippedAt = Date.now();
        console.warn(`Circuit breaker TRIPPED for provider: ${providerId}`);
      }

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
 * circuit is lazily `failures = 0` when no state is stored).
 */
export async function recordProviderSuccess(
  env: EnvBindings,
  providerId: string,
  ctx?: ExecutionContext
): Promise<void> {
  const kv = env.OMNI_CACHE;
  if (!kv) return;
  const now = Date.now();
  if (now - (lastSuccessWrite.get(providerId) ?? 0) < SUCCESS_WRITE_MIN_MS) return;

  const update = async () => {
    try {
      // Nothing stored = no failure streak: keep it that way (no write).
      // A non-zero streak or a recent failure is cleared once per minute.
      const raw = await kv.get(circuitKey(providerId));
      if (!raw) {
        lastSuccessWrite.set(providerId, now);
        return;
      }
      const previous = JSON.parse(raw) as CircuitState;
      if (!previous.failures && !previous.trippedAt) {
        lastSuccessWrite.set(providerId, now);
        return;
      }
      await kv.put(
        circuitKey(providerId),
        JSON.stringify({ failures: 0, trippedAt: null, lastFailure: 0, lastSuccess: now }),
        { expirationTtl: 3600 },
      );
      lastSuccessWrite.set(providerId, now);
    } catch {}
  };

  if (ctx) ctx.waitUntil(update());
  else await update();
}

/** Clears the per-isolate success-write throttle (tests / admin reset). */
export function resetSuccessWriteThrottle(): void {
  lastSuccessWrite.clear();
}

export async function resetCircuit(env: EnvBindings, providerId: string): Promise<void> {
  const kv = env.OMNI_CACHE;
  if (!kv) return;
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

    const circuit: CircuitState = JSON.parse(raw);
    if (!circuit.trippedAt) {
      return { state: "closed", failures: circuit.failures, trippedAt: null };
    }

    const elapsed = Date.now() - circuit.trippedAt;
    if (elapsed >= TRIP_DURATION_MS) {
      return { state: "closed", failures: 0, trippedAt: null };
    }
    if (elapsed >= HALF_OPEN_AFTER_MS) {
      return { state: "half-open", failures: circuit.failures, trippedAt: circuit.trippedAt };
    }
    return { state: "open", failures: circuit.failures, trippedAt: circuit.trippedAt };
  } catch {
    return { state: "closed", failures: 0, trippedAt: null };
  }
}
