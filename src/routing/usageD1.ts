import type { EnvBindings } from "@/types/provider";

/**
 * Cloudflare D1 backend for usage accounting (`USAGE_DB`, or fallback `DB`).
 *
 * D1 Free allows 100,000 rows written/day and 5,000,000 rows read/day (vs KV's
 * 1,000 writes/day & 1,000 lists/day), with strongly consistent atomic UPSERTs
 * across all isolates and colos — zero KV writes on the usage path.
 */

export interface D1UsageRecord {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  requestCount: number;
  lastUpdated: number;
}

export interface D1UsageDelta {
  promptTokens: number;
  completionTokens: number;
  estimatedCostUsd: number;
  requestCount: number;
}

const RETENTION_DAYS = 90;
const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS usage_buckets (
    scope TEXT NOT NULL,
    period_type TEXT NOT NULL,
    period TEXT NOT NULL,
    prompt_tokens INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0,
    estimated_cost_usd REAL NOT NULL DEFAULT 0,
    request_count INTEGER NOT NULL DEFAULT 0,
    last_updated INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (scope, period_type, period)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_usage_buckets_prune ON usage_buckets (period_type, period)`,
  `CREATE TABLE IF NOT EXISTS virtual_key_counters (
    key_id TEXT PRIMARY KEY,
    total_requests INTEGER NOT NULL DEFAULT 0,
    last_used_at INTEGER NOT NULL DEFAULT 0
  )`,
];

const UPSERT_USAGE_SQL = `INSERT INTO usage_buckets (
  scope, period_type, period,
  prompt_tokens, completion_tokens, total_tokens,
  estimated_cost_usd, request_count, last_updated
) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
ON CONFLICT (scope, period_type, period) DO UPDATE SET
  prompt_tokens = prompt_tokens + excluded.prompt_tokens,
  completion_tokens = completion_tokens + excluded.completion_tokens,
  total_tokens = total_tokens + excluded.total_tokens,
  estimated_cost_usd = estimated_cost_usd + excluded.estimated_cost_usd,
  request_count = request_count + excluded.request_count,
  last_updated = MAX(last_updated, excluded.last_updated)`;

const UPSERT_VK_COUNTER_SQL = `INSERT INTO virtual_key_counters (
  key_id, total_requests, last_used_at
) VALUES (?1, ?2, ?3)
ON CONFLICT (key_id) DO UPDATE SET
  total_requests = total_requests + excluded.total_requests,
  last_used_at = MAX(last_used_at, excluded.last_used_at)`;

let initializedDbs = new WeakSet<object>();
let schemaInflight = new WeakMap<object, Promise<void>>();
let lastPruneByDb = new WeakMap<object, number>();

/** Returns the D1 binding for usage (`USAGE_DB` preferred, falling back to `DB`). */
export function getUsageDb(env: EnvBindings): D1Database | null {
  const candidate = env.USAGE_DB ?? env.DB;
  if (!candidate || typeof (candidate as { prepare?: unknown }).prepare !== "function") return null;
  return candidate;
}

/** Auto-bootstraps the usage tables once per isolate/binding. */
export async function ensureUsageSchema(db: D1Database): Promise<void> {
  const key = db as unknown as object;
  if (initializedDbs.has(key)) return;
  const inflight = schemaInflight.get(key);
  if (inflight) return inflight;
  const task = (async () => {
    try {
      await db.batch(SCHEMA_STATEMENTS.map((sql) => db.prepare(sql)));
      initializedDbs.add(key);
    } finally {
      schemaInflight.delete(key);
    }
  })();
  schemaInflight.set(key, task);
  return task;
}

interface RawUsageRow {
  scope?: string;
  period_type?: string;
  period?: string;
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  estimated_cost_usd?: number;
  request_count?: number;
  last_updated?: number;
}

function rowToRecord(row: RawUsageRow | null | undefined): D1UsageRecord | null {
  if (!row) return null;
  const promptTokens = Number(row.prompt_tokens) || 0;
  const completionTokens = Number(row.completion_tokens) || 0;
  const totalTokens = Number(row.total_tokens) || promptTokens + completionTokens;
  const estimatedCostUsd = Number(row.estimated_cost_usd) || 0;
  const requestCount = Number(row.request_count) || 0;
  const lastUpdated = Number(row.last_updated) || 0;
  if (requestCount === 0 && totalTokens === 0 && estimatedCostUsd === 0) return null;
  return {
    promptTokens,
    completionTokens,
    totalTokens,
    estimatedCostUsd,
    requestCount,
    lastUpdated,
  };
}

/** Cutoff strings (`YYYY-MM-DD` and `YYYY-MM`) for the 90-day retention window. */
export function retentionCutoffs(nowMs = Date.now()): { cutoffDay: string; cutoffMonth: string } {
  const cutoff = new Date(nowMs - RETENTION_DAYS * 86_400_000);
  return {
    cutoffDay: cutoff.toISOString().slice(0, 10),
    cutoffMonth: cutoff.toISOString().slice(0, 7),
  };
}

/**
 * Deletes rows older than 90 days. Throttled to at most once every 24 hours
 * per isolate/binding unless `force` is set.
 */
export async function pruneOldUsageD1(db: D1Database, nowMs = Date.now(), force = false): Promise<boolean> {
  const key = db as unknown as object;
  const last = lastPruneByDb.get(key) ?? 0;
  if (!force && nowMs - last < PRUNE_INTERVAL_MS) return false;
  lastPruneByDb.set(key, nowMs);
  try {
    await ensureUsageSchema(db);
    const { cutoffDay, cutoffMonth } = retentionCutoffs(nowMs);
    await db
      .prepare(
        `DELETE FROM usage_buckets
         WHERE (period_type = 'day' AND period < ?1)
            OR (period_type = 'month' AND period < ?2)`,
      )
      .bind(cutoffDay, cutoffMonth)
      .run();
    return true;
  } catch {
    // Allow retry on next opportunity if the prune failed.
    lastPruneByDb.delete(key);
    return false;
  }
}

/**
 * Atomically upserts day + month usage rows (plus optional virtual-key counter)
 * in a single D1 `batch()` round-trip.
 */
export async function upsertUsageD1(
  db: D1Database,
  scope: string,
  periods: { day: string; month: string },
  delta: D1UsageDelta,
  virtualKeyId?: string,
  nowMs = Date.now(),
): Promise<void> {
  await ensureUsageSchema(db);
  const totalTokens = delta.promptTokens + delta.completionTokens;
  const statements: D1PreparedStatement[] = [
    db
      .prepare(UPSERT_USAGE_SQL)
      .bind(
        scope,
        "day",
        periods.day,
        delta.promptTokens,
        delta.completionTokens,
        totalTokens,
        delta.estimatedCostUsd,
        delta.requestCount,
        nowMs,
      ),
    db
      .prepare(UPSERT_USAGE_SQL)
      .bind(
        scope,
        "month",
        periods.month,
        delta.promptTokens,
        delta.completionTokens,
        totalTokens,
        delta.estimatedCostUsd,
        delta.requestCount,
        nowMs,
      ),
  ];
  if (virtualKeyId && delta.requestCount > 0) {
    statements.push(db.prepare(UPSERT_VK_COUNTER_SQL).bind(virtualKeyId, delta.requestCount, nowMs));
  }
  await db.batch(statements);
  // Best-effort 90-day retention prune (runs at most once per 24h per isolate).
  void pruneOldUsageD1(db, nowMs).catch(() => {});
}

/** Reads a single `(scope, periodType, period)` row from D1. */
export async function readUsagePeriodD1(
  db: D1Database,
  scope: string,
  periodType: "day" | "month",
  period: string,
): Promise<D1UsageRecord | null> {
  await ensureUsageSchema(db);
  const row = await db
    .prepare(
      `SELECT prompt_tokens, completion_tokens, total_tokens,
              estimated_cost_usd, request_count, last_updated
       FROM usage_buckets
       WHERE scope = ?1 AND period_type = ?2 AND period = ?3`,
    )
    .bind(scope, periodType, period)
    .first<RawUsageRow>();
  return rowToRecord(row);
}

/** Reads both `day` and `month` rows for one principal in a single SQL query. */
export async function readUsageSummaryD1(
  db: D1Database,
  scope: string,
  periods: { day: string; month: string },
): Promise<{ daily: D1UsageRecord | null; monthly: D1UsageRecord | null }> {
  await ensureUsageSchema(db);
  const res = await db
    .prepare(
      `SELECT period_type, prompt_tokens, completion_tokens, total_tokens,
              estimated_cost_usd, request_count, last_updated
       FROM usage_buckets
       WHERE scope = ?1
         AND ((period_type = 'day' AND period = ?2) OR (period_type = 'month' AND period = ?3))`,
    )
    .bind(scope, periods.day, periods.month)
    .all<RawUsageRow>();
  let daily: D1UsageRecord | null = null;
  let monthly: D1UsageRecord | null = null;
  for (const row of res.results ?? []) {
    if (row.period_type === "day") daily = rowToRecord(row);
    else if (row.period_type === "month") monthly = rowToRecord(row);
  }
  return { daily, monthly };
}

/**
 * Reads `day` and `month` rows for EVERY principal in one SQL query (used by
 * `GET /api/admin/usage` to avoid N+1 queries).
 */
export async function readAllUsageSummariesD1(
  db: D1Database,
  periods: { day: string; month: string },
): Promise<Map<string, { daily: D1UsageRecord | null; monthly: D1UsageRecord | null }>> {
  await ensureUsageSchema(db);
  const res = await db
    .prepare(
      `SELECT scope, period_type, prompt_tokens, completion_tokens, total_tokens,
              estimated_cost_usd, request_count, last_updated
       FROM usage_buckets
       WHERE (period_type = 'day' AND period = ?1)
          OR (period_type = 'month' AND period = ?2)`,
    )
    .bind(periods.day, periods.month)
    .all<RawUsageRow>();
  const map = new Map<string, { daily: D1UsageRecord | null; monthly: D1UsageRecord | null }>();
  for (const row of res.results ?? []) {
    const scope = row.scope;
    if (!scope) continue;
    let entry = map.get(scope);
    if (!entry) {
      entry = { daily: null, monthly: null };
      map.set(scope, entry);
    }
    if (row.period_type === "day") entry.daily = rowToRecord(row);
    else if (row.period_type === "month") entry.monthly = rowToRecord(row);
  }
  return map;
}

/** Reads all virtual-key request counters in one SQL query (0 KV reads). */
export async function readVirtualKeyCountersD1(
  db: D1Database,
): Promise<Record<string, { total: number; lastUsedAt: number }>> {
  await ensureUsageSchema(db);
  const res = await db
    .prepare(`SELECT key_id, total_requests, last_used_at FROM virtual_key_counters`)
    .all<{ key_id?: string; total_requests?: number; last_used_at?: number }>();
  const out: Record<string, { total: number; lastUsedAt: number }> = {};
  for (const row of res.results ?? []) {
    if (!row.key_id) continue;
    out[row.key_id] = {
      total: Number(row.total_requests) || 0,
      lastUsedAt: Number(row.last_used_at) || 0,
    };
  }
  return out;
}

/** Test helper: resets per-isolate schema/prune memos. */
export function resetUsageD1State(): void {
  initializedDbs = new WeakSet<object>();
  schemaInflight = new WeakMap<object, Promise<void>>();
  lastPruneByDb = new WeakMap<object, number>();
}
