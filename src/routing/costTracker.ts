import type { EnvBindings } from "@/types/provider";
import type { AuthPrincipal } from "@/admin/auth";
import { getProviderConfig } from "@/config/providers";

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

function getCurrentPeriods(): { day: string; month: string } {
  const now = new Date();
  return {
    day: now.toISOString().slice(0, 10),
    month: now.toISOString().slice(0, 7),
  };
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
 * isolate (KV Free allows 1000 writes/day). Usage below the window is kept in
 * memory and folded into the next write, so no accounting is lost — it is only
 * reported later. `resetUsageThrottle()` clears the in-memory state (tests).
 */
export const USAGE_WRITE_WINDOW_MS = 30_000;

interface PendingUsage {
  promptTokens: number;
  completionTokens: number;
  estimatedCostUsd: number;
  requestCount: number;
}

// `${scope}:${periodType}` -> pending delta + last successful write time.
// `bucket` is keyed by period too, so a day/month rollover starts empty.
const usageThrottle = new Map<string, { bucket: string; lastWrite: number; pending: PendingUsage }>();

/** Test helper: drops the per-isolate write throttle (and any pending usage). */
export function resetUsageThrottle(): void {
  usageThrottle.clear();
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
  const record: UsageRecord = raw ? JSON.parse(raw) : emptyUsage();
  record.promptTokens += delta.promptTokens;
  record.completionTokens += delta.completionTokens;
  record.totalTokens += delta.promptTokens + delta.completionTokens;
  record.estimatedCostUsd += delta.estimatedCostUsd;
  record.requestCount += delta.requestCount;
  record.lastUpdated = Date.now();
  const ttl = periodType === "day" ? 35 * 86400 : 400 * 86400;
  await kv.put(key, JSON.stringify(record), { expirationTtl: ttl });
}

export async function recordUsage(
  env: EnvBindings,
  principal: AuthPrincipal,
  providerId: string,
  promptTokens: number,
  completionTokens: number
): Promise<void> {
  const kv = env.OMNI_CACHE;
  if (!kv) return;

  const cost = estimateCost(providerId, promptTokens, completionTokens);
  const periods = getCurrentPeriods();
  const scope = principal.kind === "virtual" ? principal.id : "master";
  const now = Date.now();

  for (const [periodType, period] of Object.entries(periods)) {
    const throttleKey = `${scope}:${periodType}`;
    let state = usageThrottle.get(throttleKey);
    if (!state || state.bucket !== period) {
      state = { bucket: period, lastWrite: 0, pending: { promptTokens: 0, completionTokens: 0, estimatedCostUsd: 0, requestCount: 0 } };
      usageThrottle.set(throttleKey, state);
    }
    state.pending.promptTokens += promptTokens;
    state.pending.completionTokens += completionTokens;
    state.pending.estimatedCostUsd += cost;
    state.pending.requestCount += 1;

    // Inside the window: keep accumulating, the next allowed write flushes it.
    if (state.lastWrite !== 0 && now - state.lastWrite < USAGE_WRITE_WINDOW_MS) continue;

    const delta = state.pending;
    state.pending = { promptTokens: 0, completionTokens: 0, estimatedCostUsd: 0, requestCount: 0 };
    try {
      await flushUsage(kv, usageKey(scope, periodType, period), periodType, delta);
      state.lastWrite = Date.now();
    } catch {
      // Failed write: put the delta back so the next flush retries it.
      state.pending.promptTokens += delta.promptTokens;
      state.pending.completionTokens += delta.completionTokens;
      state.pending.estimatedCostUsd += delta.estimatedCostUsd;
      state.pending.requestCount += delta.requestCount;
      state.lastWrite = 0;
    }
  }
}

export async function checkBudget(
  env: EnvBindings,
  principal: AuthPrincipal,
  budget?: BudgetConfig
): Promise<Response | null> {
  if (!budget || (!budget.dailyLimitUsd && !budget.monthlyLimitUsd)) return null;
  const kv = env.OMNI_CACHE;
  if (!kv) return null;

  const periods = getCurrentPeriods();
  const scope = principal.kind === "virtual" ? principal.id : "master";

  try {
    if (budget.dailyLimitUsd) {
      const key = usageKey(scope, "day", periods.day);
      const raw = await kv.get(key);
      if (raw) {
        const record: UsageRecord = JSON.parse(raw);
        if (record.estimatedCostUsd >= budget.dailyLimitUsd) {
          return Response.json(
            { error: { message: `Daily budget exceeded ($${budget.dailyLimitUsd.toFixed(2)})`, type: "budget_exceeded" } },
            { status: 402 }
          );
        }
      }
    }
    if (budget.monthlyLimitUsd) {
      const key = usageKey(scope, "month", periods.month);
      const raw = await kv.get(key);
      if (raw) {
        const record: UsageRecord = JSON.parse(raw);
        if (record.estimatedCostUsd >= budget.monthlyLimitUsd) {
          return Response.json(
            { error: { message: `Monthly budget exceeded ($${budget.monthlyLimitUsd.toFixed(2)})`, type: "budget_exceeded" } },
            { status: 402 }
          );
        }
      }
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

  return {
    daily: dailyRaw ? JSON.parse(dailyRaw) : null,
    monthly: monthlyRaw ? JSON.parse(monthlyRaw) : null,
  };
}
