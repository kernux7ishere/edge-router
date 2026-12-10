// Per-provider KV circuit breaker with isolate-level read caching and zero-write healthy fast path.

import type { EnvBindings } from "@/types/provider";

type CircuitRecord = {
  failures: number;
  trippedAt: number | null;
  lastFailure: number;
  lastSuccess: number;
};

type CachedCircuit = {
  record: CircuitRecord;
  fetchedAt: number;
};

export type CircuitStatusSnapshot = {
  state: "closed" | "open" | "half-open";
  failures: number;
  trippedAt: number | null;
};

const FAILURE_THRESHOLD = 5;
const OPEN_WINDOW_MS = 5 * 60 * 1000;
const PROBE_DELAY_MS = 2 * 60 * 1000;
const PROBE_SAMPLE_RATE = 0.2;
const ISOLATE_CACHE_TTL_MS = 15_000;
const HEALTHY_CHECK_COOLDOWN_MS = 60_000;
const KV_RECORD_TTL_SEC = 3600;

const cachesByKv = new WeakMap<object, Map<string, CachedCircuit>>();
const activeCaches = new Set<Map<string, CachedCircuit>>();
const healthyCheckTimestamps = new Map<string, number>();

function storeKey(providerId: string): string {
  return `circuit:${providerId}`;
}

function closedRecord(): CircuitRecord {
  return { failures: 0, trippedAt: null, lastFailure: 0, lastSuccess: 0 };
}

function cacheFor(kv: KVNamespace): Map<string, CachedCircuit> {
  const ref = kv as unknown as object;
  let map = cachesByKv.get(ref);
  if (!map) {
    map = new Map();
    cachesByKv.set(ref, map);
    activeCaches.add(map);
  }
  return map;
}

function decodeRecord(raw: string | null): CircuitRecord {
  if (!raw) return closedRecord();
  try {
    const obj = JSON.parse(raw) as Partial<CircuitRecord>;
    const failures = Number(obj?.failures);
    const trippedAt = Number(obj?.trippedAt);
    return {
      failures: Number.isFinite(failures) && failures > 0 ? Math.floor(failures) : 0,
      trippedAt: Number.isFinite(trippedAt) && trippedAt > 0 ? trippedAt : null,
      lastFailure: Number(obj?.lastFailure) || 0,
      lastSuccess: Number(obj?.lastSuccess) || 0,
    };
  } catch {
    return closedRecord();
  }
}

function tripHasExpired(rec: CircuitRecord, now: number): boolean {
  return rec.trippedAt !== null && now - rec.trippedAt >= OPEN_WINDOW_MS;
}

async function persistRecord(
  kv: KVNamespace,
  providerId: string,
  record: CircuitRecord,
  now: number,
): Promise<void> {
  cacheFor(kv).set(providerId, { record, fetchedAt: now });
  await kv.put(storeKey(providerId), JSON.stringify(record), { expirationTtl: KV_RECORD_TTL_SEC }).catch(() => {});
}

async function healExpiredTrip(
  kv: KVNamespace,
  providerId: string,
  record: CircuitRecord,
  now: number,
): Promise<CircuitRecord> {
  if (!tripHasExpired(record, now)) return record;
  const reset: CircuitRecord = {
    failures: 0,
    trippedAt: null,
    lastFailure: record.lastFailure,
    lastSuccess: record.lastSuccess || now,
  };
  await persistRecord(kv, providerId, reset, now);
  return reset;
}

function runDeferred(ctx: ExecutionContext | undefined, work: () => Promise<void>): Promise<void> {
  if (ctx) {
    ctx.waitUntil(work());
    return Promise.resolve();
  }
  return work();
}

export async function isProviderAvailable(env: EnvBindings, providerId: string): Promise<boolean> {
  const kv = env.OMNI_CACHE;
  if (!kv) return true;

  try {
    const now = Date.now();
    const cache = cacheFor(kv);
    const cached = cache.get(providerId);
    let record: CircuitRecord;

    if (cached && now - cached.fetchedAt < ISOLATE_CACHE_TTL_MS) {
      record = cached.record;
    } else {
      record = decodeRecord(await kv.get(storeKey(providerId)));
      cache.set(providerId, { record, fetchedAt: now });
    }

    if (record.trippedAt === null) return true;
    if (tripHasExpired(record, now)) {
      record = await healExpiredTrip(kv, providerId, record, now);
      if (record.trippedAt === null) return true;
    }

    const elapsed = now - record.trippedAt;
    if (elapsed < PROBE_DELAY_MS) return false;
    if (elapsed < OPEN_WINDOW_MS) return Math.random() < PROBE_SAMPLE_RATE;
    return true;
  } catch {
    return true;
  }
}

export async function recordProviderFailure(
  env: EnvBindings,
  providerId: string,
  ctx?: ExecutionContext,
): Promise<void> {
  const kv = env.OMNI_CACHE;
  if (!kv) return;

  // Ensure the next success cannot be throttled out of clearing this failure.
  healthyCheckTimestamps.delete(providerId);

  return runDeferred(ctx, async () => {
    try {
      const now = Date.now();
      const record = decodeRecord(await kv.get(storeKey(providerId)));
      record.failures += 1;
      record.lastFailure = now;

      if (record.failures >= FAILURE_THRESHOLD) {
        const wasTripped = record.trippedAt !== null;
        record.trippedAt = now;
        console.warn(
          `[EdgeRouter Circuit] ${wasTripped ? "RE-TRIPPED" : "TRIPPED"} provider=${providerId} failures=${record.failures}`,
        );
      }

      await persistRecord(kv, providerId, record, now);
    } catch {
      // Non-fatal telemetry failure
    }
  });
}

export async function recordProviderSuccess(
  env: EnvBindings,
  providerId: string,
  ctx?: ExecutionContext,
): Promise<void> {
  const kv = env.OMNI_CACHE;
  if (!kv) return;

  const now = Date.now();
  const cached = cacheFor(kv).get(providerId);
  const hasCachedError = Boolean(cached && (cached.record.failures > 0 || cached.record.trippedAt !== null));
  if (!hasCachedError && now - (healthyCheckTimestamps.get(providerId) ?? 0) < HEALTHY_CHECK_COOLDOWN_MS) {
    return;
  }

  return runDeferred(ctx, async () => {
    try {
      const raw = await kv.get(storeKey(providerId));
      if (!raw) {
        cacheFor(kv).set(providerId, { record: closedRecord(), fetchedAt: now });
        healthyCheckTimestamps.set(providerId, now);
        return;
      }

      const current = decodeRecord(raw);
      if (current.failures === 0 && current.trippedAt === null) {
        cacheFor(kv).set(providerId, { record: current, fetchedAt: now });
        healthyCheckTimestamps.set(providerId, now);
        return;
      }

      const healed: CircuitRecord = { failures: 0, trippedAt: null, lastFailure: 0, lastSuccess: now };
      await persistRecord(kv, providerId, healed, now);
      healthyCheckTimestamps.set(providerId, now);
    } catch {
      // Non-fatal telemetry failure
    }
  });
}

export function resetSuccessWriteThrottle(): void {
  healthyCheckTimestamps.clear();
  for (const map of activeCaches) map.clear();
}

export async function resetCircuit(env: EnvBindings, providerId: string): Promise<void> {
  const kv = env.OMNI_CACHE;
  if (!kv) return;
  healthyCheckTimestamps.delete(providerId);
  cacheFor(kv).delete(providerId);
  await kv.delete(storeKey(providerId)).catch(() => {});
}

export async function getCircuitStatus(
  env: EnvBindings,
  providerId: string,
): Promise<CircuitStatusSnapshot> {
  const kv = env.OMNI_CACHE;
  if (!kv) return { state: "closed", failures: 0, trippedAt: null };

  try {
    const raw = await kv.get(storeKey(providerId));
    if (!raw) return { state: "closed", failures: 0, trippedAt: null };

    const now = Date.now();
    const record = await healExpiredTrip(kv, providerId, decodeRecord(raw), now);
    if (record.trippedAt === null) {
      return { state: "closed", failures: record.failures, trippedAt: null };
    }

    const state = now - record.trippedAt >= PROBE_DELAY_MS ? "half-open" : "open";
    return { state, failures: record.failures, trippedAt: record.trippedAt };
  } catch {
    return { state: "closed", failures: 0, trippedAt: null };
  }
}
