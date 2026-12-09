import type { EnvBindings } from "@/types/provider";

/**
 * Daily Cloudflare Workers AI Neuron budget guard (H6).
 *
 * Workers AI Free tier grants 10,000 Neurons/day (resets 00:00 UTC).
 * Reserves 2,000 Neurons exclusively for utility surfaces (`clef-omni`
 * decisions, moderation, rerank, embedding) by soft-capping chat at 8,000
 * Neurons/day so chat sheds cleanly to external free providers before
 * exhausting the daily allowance.
 *
 * Persists daily totals atomically in D1 (`USAGE_DB ?? DB`) with a 15 s
 * isolate L1 cache (0 extra queries on hot paths) and falls back cleanly to
 * isolate-only tracking when D1 is absent (zero KV writes).
 */

export const DAILY_NEURON_LIMIT = 10_000;
export const RESERVED_UTILITY_NEURONS = 2_000;
export const CHAT_NEURON_SOFT_CAP = DAILY_NEURON_LIMIT - RESERVED_UTILITY_NEURONS;

export type NeuronSurface = "chat" | "utility";

export interface NeuronBudgetStatus {
  allowed: boolean;
  surface: NeuronSurface;
  used: number;
  limit: number;
  remaining: number;
  dailyLimit: number;
  reservedUtility: number;
  day: string;
}

export type NeuronUsageInput =
  | number
  | {
      promptTokens?: number;
      completionTokens?: number;
      calls?: number;
      neurons?: number;
      surface?: NeuronSurface;
    };

const CACHE_TTL_MS = 15_000;

const CREATE_TABLE_SQL = `CREATE TABLE IF NOT EXISTS ai_neurons_daily (
  day TEXT PRIMARY KEY,
  neurons REAL NOT NULL DEFAULT 0,
  chat_neurons REAL NOT NULL DEFAULT 0,
  utility_neurons REAL NOT NULL DEFAULT 0,
  requests INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
)`;

const UPSERT_NEURONS_SQL = `INSERT INTO ai_neurons_daily (
  day, neurons, chat_neurons, utility_neurons, requests, updated_at
) VALUES (?1, ?2, ?3, ?4, 1, ?5)
ON CONFLICT (day) DO UPDATE SET
  neurons = neurons + excluded.neurons,
  chat_neurons = chat_neurons + excluded.chat_neurons,
  utility_neurons = utility_neurons + excluded.utility_neurons,
  requests = requests + 1,
  updated_at = MAX(updated_at, excluded.updated_at)`;

interface IsolateNeuronState {
  day: string;
  localTotal: number;
  cachedTotal: number;
  syncedAt: number;
}

const ISOLATE_ONLY_KEY = {};
let stateByKey = new WeakMap<object, IsolateNeuronState>();
let initializedDbs = new WeakSet<object>();
let schemaInflight = new WeakMap<object, Promise<void>>();

function utcDay(nowMs = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function getNeuronDb(env?: EnvBindings): D1Database | null {
  const candidate = env?.USAGE_DB ?? env?.DB;
  if (!candidate || typeof (candidate as { prepare?: unknown }).prepare !== "function") return null;
  return candidate;
}

function getState(db: D1Database | null, day: string): IsolateNeuronState {
  const key = (db as unknown as object) ?? ISOLATE_ONLY_KEY;
  let state = stateByKey.get(key);
  if (!state || state.day !== day) {
    state = { day, localTotal: 0, cachedTotal: 0, syncedAt: 0 };
    stateByKey.set(key, state);
  }
  return state;
}

async function ensureNeuronSchema(db: D1Database): Promise<void> {
  const key = db as unknown as object;
  if (initializedDbs.has(key)) return;
  const inflight = schemaInflight.get(key);
  if (inflight) return inflight;
  const task = (async () => {
    try {
      await db.prepare(CREATE_TABLE_SQL).run();
      initializedDbs.add(key);
    } finally {
      schemaInflight.delete(key);
    }
  })();
  schemaInflight.set(key, task);
  return task;
}

function isUtilityModel(model: string): boolean {
  return /clef|bge|rerank|guard|moderation|embed|distilbert|whisper/i.test(model || "");
}

/**
 * Estimates Cloudflare Workers AI Neurons for a model call from prompt and
 * completion token counts using published model-tier ballpark rates.
 */
export function estimateNeurons(model: string, promptTokens: number, completionTokens: number): number {
  const p = Number.isFinite(promptTokens) && promptTokens > 0 ? promptTokens : 0;
  const c = Number.isFinite(completionTokens) && completionTokens > 0 ? completionTokens : 0;
  if (p === 0 && c === 0) return 0;

  const id = (model || "").toLowerCase();
  let inPer1k = 10;
  let outPer1k = 40;

  if (/70b|72b|120b|405b|large-2|qwq-32b|deepseek-r1/.test(id)) {
    inPer1k = 27;
    outPer1k = 205;
  } else if (/24b|27b|32b|20b|17b|12b|scout|maverick/.test(id)) {
    inPer1k = 15;
    outPer1k = 65;
  } else if (isUtilityModel(id)) {
    inPer1k = 4;
    outPer1k = 15;
  } else if (/1b|3b|4b|7b|8b|micro|nano|mini|small|fast/.test(id)) {
    inPer1k = 6;
    outPer1k = 25;
  }

  const raw = (p / 1000) * inPer1k + (c / 1000) * outPer1k;
  return Math.max(0.1, Math.round(raw * 100) / 100);
}

/**
 * Checks whether a Workers AI call on `surface` is within today's UTC Neuron budget.
 * - `"chat"`: soft-capped at `CHAT_NEURON_SOFT_CAP` (8,000 Neurons/day).
 * - `"utility"`: allowed up to `DAILY_NEURON_LIMIT` (10,000 Neurons/day).
 */
export async function checkWorkersAiNeuronBudget(
  env: EnvBindings | undefined,
  surface: NeuronSurface,
  nowMs = Date.now(),
): Promise<NeuronBudgetStatus> {
  const day = utcDay(nowMs);
  const db = getNeuronDb(env);
  const state = getState(db, day);

  if (db && (state.syncedAt === 0 || nowMs - state.syncedAt >= CACHE_TTL_MS)) {
    try {
      await ensureNeuronSchema(db);
      const row = await db
        .prepare(`SELECT neurons FROM ai_neurons_daily WHERE day = ?1`)
        .bind(day)
        .first<{ neurons?: number }>();
      const dbTotal = Number(row?.neurons) || 0;
      state.cachedTotal = Math.max(dbTotal, state.localTotal);
      state.syncedAt = nowMs;
    } catch {
      // D1 error: gracefully fall back to isolate-local estimate.
    }
  }

  const used = Math.max(state.cachedTotal, state.localTotal);
  const limit = surface === "chat" ? CHAT_NEURON_SOFT_CAP : DAILY_NEURON_LIMIT;
  return {
    allowed: used < limit,
    surface,
    used,
    limit,
    remaining: Math.max(0, limit - used),
    dailyLimit: DAILY_NEURON_LIMIT,
    reservedUtility: RESERVED_UTILITY_NEURONS,
    day,
  };
}

/**
 * Records estimated Neurons for a Workers AI call into isolate L1 cache and
 * (when configured) atomically into D1 `ai_neurons_daily`. Never uses KV.
 */
export async function recordWorkersAiNeurons(
  env: EnvBindings | undefined,
  model: string,
  tokensOrCalls: NeuronUsageInput,
  nowMs = Date.now(),
): Promise<number> {
  let delta = 0;
  let surface: NeuronSurface = isUtilityModel(model) ? "utility" : "chat";

  if (typeof tokensOrCalls === "number") {
    const n = Number.isFinite(tokensOrCalls) && tokensOrCalls > 0 ? tokensOrCalls : 0;
    if (n > 0) {
      delta = Math.max(1, estimateNeurons(model, n, 0));
    }
  } else if (tokensOrCalls && typeof tokensOrCalls === "object") {
    if (tokensOrCalls.surface) surface = tokensOrCalls.surface;
    if (typeof tokensOrCalls.neurons === "number" && Number.isFinite(tokensOrCalls.neurons)) {
      delta = Math.max(0, tokensOrCalls.neurons);
    } else {
      const est = estimateNeurons(
        model,
        tokensOrCalls.promptTokens ?? 0,
        tokensOrCalls.completionTokens ?? 0,
      );
      if (est > 0) {
        delta = est;
      } else if (typeof tokensOrCalls.calls === "number" && tokensOrCalls.calls > 0) {
        delta = Math.max(1, tokensOrCalls.calls);
      }
    }
  }

  if (delta <= 0) return 0;

  const day = utcDay(nowMs);
  const db = getNeuronDb(env);
  const state = getState(db, day);

  // Update isolate L1 synchronously so immediate checks see the new usage.
  state.localTotal += delta;
  state.cachedTotal = Math.max(state.cachedTotal + delta, state.localTotal);

  if (db) {
    try {
      await ensureNeuronSchema(db);
      const chatDelta = surface === "chat" ? delta : 0;
      const utilDelta = surface === "utility" ? delta : 0;
      await db
        .prepare(UPSERT_NEURONS_SQL)
        .bind(day, delta, chatDelta, utilDelta, nowMs)
        .run();
    } catch {
      // Best-effort D1 persistence: never break a served response.
    }
  }

  return delta;
}

/** Test helper: clears isolate L1 cache and D1 schema initialization state. */
export function resetNeuronGuardForTests(): void {
  stateByKey = new WeakMap<object, IsolateNeuronState>();
  initializedDbs = new WeakSet<object>();
  schemaInflight = new WeakMap<object, Promise<void>>();
}
