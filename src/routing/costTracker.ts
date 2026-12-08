import type { EnvBindings } from "@/types/provider";
import type { AuthPrincipal } from "@/admin/auth";
import { getProviderConfig } from "@/config/providers";
import { meterSseUsage, type StreamUsageSummary } from "@/routing/streamUsage";

/**
 * Cost tracking and budget enforcement using Cloudflare KV.
 * Tracks total tokens and estimated cost per virtual key and master principal.
 */

export interface UsageRecord {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  requestCount: number;
  lastUpdated: number;
}

interface BudgetConfig {
  dailyLimitUsd?: number;
  monthlyLimitUsd?: number;
}

function usageKey(scope: string, id: string, period: string): string {
  return `usage:${scope}:${id}:${period}`;
}

function periodFor(periodType: string, date = new Date()): string {
  return periodType === "day" ? date.toISOString().slice(0, 10) : date.toISOString().slice(0, 7);
}

function getCurrentPeriods(): { day: string; month: string } {
  return { day: periodFor("day"), month: periodFor("month") };
}

export function estimateCost(
  providerId: string,
  promptTokens: number,
  completionTokens: number
): number {
  const cfg = getProviderConfig(providerId);
  if (!cfg) return 0;
  const inputCost = (promptTokens / 1_000_000) * cfg.costPerMillionInput;
  const outputCost = (completionTokens / 1_000_000) * cfg.costPerMillionOutput;
  return inputCost + outputCost;
}

/**
 * Minimum time between two KV writes for the same (scope, periodType) on this
 * isolate (KV Free allows 1000 writes/day). Usage below the window stays in a
 * per-isolate pending delta and is folded into the next write.
 *
 * The delta lives in memory until the next allowed write. A bucket rollover
 * (`day` → `month` change) flushes the old bucket *before* switching state, so
 * crossing midnight/month end never drops it; `flushPendingUsage` exposes the
 * same flush to callers that own a storage/lifecycle path.
 */
export const USAGE_WRITE_WINDOW_MS = 30_000;

interface PendingUsage {
  promptTokens: number;
  completionTokens: number;
  estimatedCostUsd: number;
  requestCount: number;
}

interface ThrottleState {
  /** Period key (`2026-12-08` / `2026-12`) the pending delta belongs to. */
  bucket: string;
  lastWrite: number;
  pending: PendingUsage;
}

function emptyPending(): PendingUsage {
  return { promptTokens: 0, completionTokens: 0, estimatedCostUsd: 0, requestCount: 0 };
}

function addPending(target: PendingUsage, delta: PendingUsage): void {
  target.promptTokens += delta.promptTokens;
  target.completionTokens += delta.completionTokens;
  target.estimatedCostUsd += delta.estimatedCostUsd;
  target.requestCount += delta.requestCount;
}

function hasPending(delta: PendingUsage): boolean {
  return (
    delta.requestCount > 0 ||
    delta.promptTokens > 0 ||
    delta.completionTokens > 0 ||
    delta.estimatedCostUsd > 0
  );
}

// `${scope}:${periodType}` -> pending delta, the period it belongs to and the
// last successful write time.
const usageThrottle = new Map<string, ThrottleState>();

/** Test helper: drops the per-isolate write throttle (and any pending usage). */
export function resetUsageThrottle(): void {
  usageThrottle.clear();
}

/**
 * Pending (not yet written) usage of one (scope, period) bucket.
 * `checkBudget` adds it to the stored record so a key that is already over
 * budget inside the throttle window is stopped without waiting for the flush.
 */
function pendingFor(scope: string, periodType: string, period: string): PendingUsage {
  const state = usageThrottle.get(`${scope}:${periodType}`);
  if (!state || state.bucket !== period) return emptyPending();
  return state.pending;
}

function emptyUsage(): UsageRecord {
  return {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: 0,
    requestCount: 0,
    lastUpdated: 0,
  };
}

async function flushUsage(
  kv: KVNamespace,
  key: string,
  periodType: string,
  delta: PendingUsage
): Promise<void> {
  const raw = await kv.get(key);
  let record: UsageRecord = emptyUsage();
  if (raw) {
    try {
      record = { ...emptyUsage(), ...(JSON.parse(raw) as Partial<UsageRecord>) };
    } catch {
      // Corrupt record: account this delta on a fresh one instead of losing it.
    }
  }
  record.promptTokens += delta.promptTokens;
  record.completionTokens += delta.completionTokens;
  record.totalTokens += delta.promptTokens + delta.completionTokens;
  record.estimatedCostUsd += delta.estimatedCostUsd;
  record.requestCount += delta.requestCount;
  record.lastUpdated = Date.now();
  const ttl = periodType === "day" ? 35 * 86400 : 400 * 86400;
  await kv.put(key, JSON.stringify(record), { expirationTtl: ttl });
}

/**
 * Writes the pending delta of one throttle entry. The delta is detached from
 * the entry first: a failed write puts it back on a fresh bucket so the next
 * flush retries it, even when the period rolled over in between.
 */
async function writePending(
  kv: KVNamespace,
  scope: string,
  periodType: string,
  state: ThrottleState
): Promise<void> {
  const delta = state.pending;
  if (!hasPending(delta)) return;
  state.pending = emptyPending();
  const bucket = state.bucket;
  try {
    await flushUsage(kv, usageKey(scope, periodType, bucket), periodType, delta);
    state.lastWrite = Date.now();
  } catch {
    // Failed write: put the delta back so the next flush retries it.
    addPending(state.pending, delta);
    state.lastWrite = 0;
  }
}

function addUsage(env: EnvBindings, principal: AuthPrincipal, delta: PendingUsage): void {
  const kv = env.OMNI_CACHE;
  if (!kv) return;
  const scope = principal.kind === "virtual" ? principal.id : "master";
  const now = Date.now();
  const periods = getCurrentPeriods();

  const writes: Array<Promise<void>> = [];
  for (const [periodType, period] of Object.entries(periods)) {
    const throttleKey = `${scope}:${periodType}`;
    let state = usageThrottle.get(throttleKey);
    if (state && state.bucket !== period) {
      // Rollover: the old bucket (e.g. yesterday's `day`) must be written
      // before the state is replaced, or its pending delta is dropped.
      const previous = state;
      writes.push(writePending(kv, scope, periodType, previous).catch(() => {}));
      usageThrottle.delete(throttleKey);
      state = undefined;
    }
    if (!state) {
      state = { bucket: period, lastWrite: 0, pending: emptyPending() };
      usageThrottle.set(throttleKey, state);
    }
    addPending(state.pending, delta);

    // Inside the window: keep accumulating, the next allowed write flushes it.
    if (state.lastWrite !== 0 && now - state.lastWrite < USAGE_WRITE_WINDOW_MS) continue;
    writes.push(writePending(kv, scope, periodType, state));
  }
  if (writes.length > 0) {
    // `writes` runs the throttled KV writes; a failure is already contained
    // inside `writePending` (the delta is queued for the next flush).
    void Promise.all(writes).catch(() => {});
  }
}

export async function recordUsage(
  env: EnvBindings,
  principal: AuthPrincipal,
  providerId: string,
  promptTokens: number,
  completionTokens: number
): Promise<void> {
  const cost = estimateCost(providerId, promptTokens, completionTokens);
  addUsage(env, principal, {
    promptTokens,
    completionTokens,
    estimatedCostUsd: cost,
    requestCount: 1,
  });
}

/**
 * P1-C1: records one *served* streamed chat request.
 *
 * Upstreams that send `usage` on the SSE stream are billed by tokens; the rest
 * are still one request (tokens unknown, cost 0) so request-count budgets and
 * the usage page see stream traffic — which is the default for opencode /
 * Claude Code clients. Tokens are never invented: an upstream that sends no
 * `usage` records the request with 0 tokens / $0.
 */
export function recordStreamUsage(
  env: EnvBindings,
  principal: AuthPrincipal | null | undefined,
  providerId: string,
  usage: StreamUsageSummary | { observed?: boolean; promptTokens?: number; completionTokens?: number } | null | undefined
): void {
  if (!principal) return;
  const observed = usage?.observed === true;
  const prompt = observed ? Math.max(0, Math.floor(Number(usage?.promptTokens) || 0)) : 0;
  const completion = observed ? Math.max(0, Math.floor(Number(usage?.completionTokens) || 0)) : 0;
  const cost = observed ? estimateCost(providerId, prompt, completion) : 0;
  addUsage(env, principal, {
    promptTokens: prompt,
    completionTokens: completion,
    estimatedCostUsd: cost,
    requestCount: 1,
  });
}

/**
 * Wraps a streamed Response so the SSE `usage` it carries is recorded against
 * the principal when the stream finishes (P1-C1). Use the returned Response as
 * the value handed back to the client.
 */
export function meterStreamResponse(
  env: EnvBindings,
  principal: AuthPrincipal | null | undefined,
  providerId: string,
  response: Response
): Response {
  if (!principal) return response;
  return meterSseUsage(response, {
    onEnd: (summary) => recordStreamUsage(env, principal, providerId, summary),
  });
}

/** A usable budget limit: a finite, strictly positive number. */
function isPositiveLimit(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * P1-C2: writes every pending bucket of this isolate right away. Safe to call
 * from any storage/lifecycle path; a failed write leaves the delta queued for
 * the next flush (nothing is dropped).
 */
export async function flushPendingUsage(env: EnvBindings): Promise<void> {
  const kv = env.OMNI_CACHE;
  if (!kv) return;
  const jobs: Array<Promise<void>> = [];
  for (const [throttleKey, state] of usageThrottle) {
    const sep = throttleKey.lastIndexOf(":");
    if (sep === -1) continue;
    const scope = throttleKey.slice(0, sep);
    const periodType = throttleKey.slice(sep + 1);
    jobs.push(writePending(kv, scope, periodType, state));
  }
  await Promise.allSettled(jobs);
}

async function readStoredCost(kv: KVNamespace, key: string): Promise<number> {
  const raw = await kv.get(key);
  if (!raw) return 0;
  try {
    const cost = Number((JSON.parse(raw) as UsageRecord).estimatedCostUsd);
    return Number.isFinite(cost) && cost > 0 ? cost : 0;
  } catch {
    return 0;
  }
}

export async function checkBudget(
  env: EnvBindings,
  principal: AuthPrincipal,
  budget?: BudgetConfig
): Promise<Response | null> {
  if (!budget) return null;
  const daily = isPositiveLimit(budget.dailyLimitUsd) ? budget.dailyLimitUsd : undefined;
  const monthly = isPositiveLimit(budget.monthlyLimitUsd) ? budget.monthlyLimitUsd : undefined;
  if (!daily && !monthly) return null;
  const kv = env.OMNI_CACHE;
  if (!kv) return null;

  const periods = getCurrentPeriods();
  const scope = principal.kind === "virtual" ? principal.id : "master";

  const exceeds = async (periodType: "day" | "month", limit: number): Promise<boolean> => {
    const stored = await readStoredCost(kv, usageKey(scope, periodType, periods[periodType]));
    const pending = pendingFor(scope, periodType, periods[periodType]);
    // KV lags the in-memory delta by up to the throttle window: count both.
    return stored + pending.estimatedCostUsd >= limit;
  };

  try {
    if (daily && (await exceeds("day", daily))) {
      return Response.json(
        { error: { message: `Daily budget exceeded ($${daily.toFixed(2)})`, type: "budget_exceeded" } },
        { status: 402 }
      );
    }
    if (monthly && (await exceeds("month", monthly))) {
      return Response.json(
        { error: { message: `Monthly budget exceeded ($${monthly.toFixed(2)})`, type: "budget_exceeded" } },
        { status: 402 }
      );
    }
  } catch {}

  return null;
}

export async function getUsageSummary(
  env: EnvBindings,
  principalId: string
): Promise<{ daily: UsageRecord | null; monthly: UsageRecord | null }> {
  const kv = env.OMNI_CACHE;
  if (!kv) return { daily: null, monthly: null };

  const periods = getCurrentPeriods();
  const [dailyRaw, monthlyRaw] = await Promise.all([
    kv.get(usageKey(principalId, "day", periods.day)),
    kv.get(usageKey(principalId, "month", periods.month)),
  ]);

  const withPending = (raw: string | null, periodType: "day" | "month"): UsageRecord | null => {
    let record: UsageRecord | null = null;
    if (raw) {
      try {
        record = { ...emptyUsage(), ...(JSON.parse(raw) as Partial<UsageRecord>) };
      } catch {
        record = null;
      }
    }
    const pending = pendingFor(principalId, periodType, periods[periodType]);
    if (!hasPending(pending)) return record;
    // Show what the budget check will see, not the stale stored copy.
    const base = record ?? emptyUsage();
    return {
      promptTokens: base.promptTokens + pending.promptTokens,
      completionTokens: base.completionTokens + pending.completionTokens,
      totalTokens: base.totalTokens + pending.promptTokens + pending.completionTokens,
      estimatedCostUsd: base.estimatedCostUsd + pending.estimatedCostUsd,
      requestCount: base.requestCount + pending.requestCount,
      lastUpdated: Math.max(base.lastUpdated, Date.now()),
    };
  };

  return {
    daily: withPending(dailyRaw, "day"),
    monthly: withPending(monthlyRaw, "month"),
  };
}
