import type { EnvBindings, ProviderConfig } from "@/types/provider";
import type { AuthPrincipal } from "@/admin/auth";
import { getProviderConfig } from "@/config/providers";
import { normalizeProviderId } from "@/config/providerAliases";
import { meterSseUsage, type StreamUsageSummary } from "@/routing/streamUsage";
import { withRateLimit } from "@/routing/rateLimiter";
import { getMany } from "@/models/kvBatch";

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

/**
 * THE canonical usage key of a principal and period, e.g.
 * `usage:master:day:2026-12-09`. Per-isolate shards append `:<isolate>` to it.
 */
function usageBaseKey(scope: string, periodType: "day" | "month", period: string): string {
  return usageKey(scope, periodType, period);
}

/**
 * Additional key prefixes holding this principal's history, written by builds
 * whose reader and writer put the period and the period type in different
 * segments (e.g. `usage:master:2026-12-09:day:…`). Summing them restores
 * records the canonical layout alone would hide.
 */
function legacyUsagePrefixes(scope: string, periodType: "day" | "month", period: string): string[] {
  const canonical = usageBaseKey(scope, periodType, period);
  // Layouts seen in the live store and in earlier builds:
  //   usage:<scope>:<periodType>:<period>[:<isolate>]   ← canonical (current)
  //   usage:<scope>:<period>:<periodType>               ← e.g. usage:master:month:2026-12 (exact key)
  //   usage:<scope>:<period>:<periodType>:<isolate>     ← same, sharded
  //   usage:<scope>:<period>:<periodType>:…             ← prefix form
  // Each returned entry is a PREFIX; an exact key is also matched by its own
  // prefix, so the caller must list under it and include the bare key itself.
  const variants = [
    canonical + ":", // canonical shards (the reader adds the bare key too)
    `usage:${scope}:${period}:${periodType}:`,
    `usage:${scope}:${period}:${periodType}`,
  ];
  return Array.from(new Set(variants)).filter((prefix) => prefix !== canonical + ":");
}

/**
 * Per-isolate shard of a usage record (P1-C3).
 *
 * KV has no atomic increment: two isolates flushing the same record read the
 * same value and the second write wins, silently losing the first delta. Each
 * isolate writes its own shard instead and `getUsageSummary`/`checkBudget` add
 * the shards up. The shard id is stable for the isolate lifetime.
 */
let isolateIdCache: string | null = null;

/**
 * Stable id of this isolate, created lazily.
 *
 * Cloudflare forbids `crypto.randomUUID()` at module top level (error 10021:
 * "random values cannot be generated in the global scope"), so the id is made
 * on first use and memoized — still one id per isolate lifetime.
 */
function getIsolateId(): string {
  if (isolateIdCache) return isolateIdCache;
  try {
    isolateIdCache =
      (globalThis as { crypto?: { randomUUID?: () => string } }).crypto?.randomUUID?.().slice(0, 8) ||
      Math.random().toString(36).slice(2, 10);
  } catch {
    isolateIdCache = `iso${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  }
  return isolateIdCache;
}

function usageShardKey(scope: string, id: string, period: string): string {
  return `${usageKey(scope, id, period)}:${getIsolateId()}`;
}

/** Sums a record and all its isolate shards (one batched read). */
interface UsageReadDetail {
  /** Prefixes consulted, in order (diagnostic). */
  prefixes: string[];
  /** Keys found and read (diagnostic). */
  keys: string[];
  /** What each key contributed (diagnostic). */
  perKey: Array<{ key: string; record: UsageRecord }>;
}

/**
 * Sums every stored record of one principal and period: the canonical key, its
 * per-isolate shards, and the layouts older builds wrote (so existing history
 * stays visible after a key-layout fix).
 */
async function readUsageTotal(
  kv: KVNamespace,
  scope: string,
  periodType: "day" | "month",
  period: string,
  detail?: UsageReadDetail,
): Promise<UsageRecord> {
  const record = emptyUsage();
  const prefixes = [usageBaseKey(scope, periodType, period), ...legacyUsagePrefixes(scope, periodType, period)];
  if (detail) detail.prefixes = prefixes;

  // Every key under every known layout. A binding without `list` (tests, old
  // runtimes) simply sees the canonical key.
  const names = new Set<string>();
  for (const prefix of prefixes) {
    const base = prefix.replace(/:$/, "");
    names.add(base);
    // Shard names the writer recorded in a stable pointer (reliable `get`),
    // because `list` can lag across colos.
    try {
      const pointer = await kv.get(shardPointerKey(base));
      if (pointer) {
        const parsed = JSON.parse(pointer) as unknown;
        for (const name of Array.isArray(parsed) ? parsed : []) {
          if (typeof name === "string" && name.startsWith(prefix.replace(/:$/, ""))) names.add(name);
        }
      }
    } catch {
      // No pointer: fall back to the list result.
    }
    try {
      const listed = await kv.list({ prefix, pagination: undefined } as never);
      for (const key of listed.keys ?? []) {
        const name = typeof key === "string" ? key : key.name;
        if (name.startsWith(prefix) || name === prefix.replace(/:$/, "")) names.add(name);
      }
    } catch {
      // No `list` support: the canonical key alone.
    }
  }

  // ≤ 100 keys per KV bulk call (GET_BULK limit): a busy period can have more
  // shards than that, and an over-long batch throws every usage read away.
  const values = await getMany(kv as never, [...names]);
  const entries = values instanceof Map ? [...values.entries()] : [];
  for (const [key, raw] of entries) {
    if (!raw) continue;
    const before = { ...record };
    addRecord(record, raw);
    if (detail) {
      detail.keys.push(key);
      detail.perKey.push({
        key,
        record: {
          promptTokens: record.promptTokens - before.promptTokens,
          completionTokens: record.completionTokens - before.completionTokens,
          totalTokens: record.totalTokens - before.totalTokens,
          estimatedCostUsd: record.estimatedCostUsd - before.estimatedCostUsd,
          requestCount: record.requestCount - before.requestCount,
          lastUpdated: 0,
        },
      });
    }
  }

  // A request answered by this isolate must be visible here at once, even if
  // KV has not replicated the shard to this colo's view yet. `max` keeps a
  // shard already included in the sum from being counted twice.
  //
  // Known limitation: `own` is THIS isolate's written total, so two colos can
  // legitimately report different numbers while KV catches up (the stored sum
  // misses shards the other colo wrote). The floor never lowers a value here,
  // and `?debug=1` reports `ownFloor` and `keysFound` separately so the cause
  // is visible rather than guessed.
  const own = ownUsageFor(scope, periodType, period);
  if (own && typeof detail !== "undefined") {
    // Provenance for the diagnostic: which part came from the floor.
    (detail as UsageReadDetail & { floorApplied?: boolean }).floorApplied =
      own.requestCount > record.requestCount;
  }
  if (own) {
    record.promptTokens = Math.max(record.promptTokens, own.promptTokens);
    record.completionTokens = Math.max(record.completionTokens, own.completionTokens);
    record.totalTokens = Math.max(record.totalTokens, own.totalTokens);
    record.estimatedCostUsd = Math.max(record.estimatedCostUsd, own.estimatedCostUsd);
    record.requestCount = Math.max(record.requestCount, own.requestCount);
    record.lastUpdated = Math.max(record.lastUpdated, own.lastUpdated);
  }
  return record;
}

/** Adds one stored record (JSON string) to `target`. */
function addRecord(target: UsageRecord, raw: string | null | undefined): void {
  if (!raw) return;
  try {
    const parsed = JSON.parse(raw) as Partial<UsageRecord>;
    target.promptTokens += Number(parsed.promptTokens) || 0;
    target.completionTokens += Number(parsed.completionTokens) || 0;
    target.totalTokens += Number(parsed.totalTokens) || 0;
    target.estimatedCostUsd += Number(parsed.estimatedCostUsd) || 0;
    target.requestCount += Number(parsed.requestCount) || 0;
    target.lastUpdated = Math.max(target.lastUpdated, Number(parsed.lastUpdated) || 0);
  } catch {
    // Corrupt record: ignore it rather than fail the whole summary.
  }
}

function periodFor(periodType: string, date = new Date()): string {
  return periodType === "day" ? date.toISOString().slice(0, 10) : date.toISOString().slice(0, 7);
}

function getCurrentPeriods(): { day: string; month: string } {
  return { day: periodFor("day"), month: periodFor("month") };
}

/** Exact id, then common spellings: `agy` (alias), `River`, `river-ai`. */
/**
 * Published per-million prices for models that appear under several providers
 * (a custom provider usually proxies one of them). Used only when neither an
 * explicit price nor a provider price exists, so a custom provider saved
 * without rates still records a realistic cost instead of silently $0.
 *
 * Sources: each provider's own price page (see the block at the top of
 * src/config/providers.ts).
 */
const MODEL_PRICES: Array<{ match: RegExp; input: number; output: number }> = [
  // DeepSeek-V4.1-Flash (deepseek / ollama 0.3-1.2; openrouter/hf 0.05-0.48).
  { match: /deepseek-v4\.1-flash|deepseek-flash/i, input: 0.05, output: 0.48 },
  { match: /deepseek-v4|deepseek-r1|deepseek-chat|deepseek-reasoner/i, input: 0.3, output: 1.2 },
  // Gemini flash family.
  { match: /gemini-[\d.]+-flash/i, input: 0.75, output: 3.75 },
];

/** The best known price for a model id (0 when nothing matches). */
export function knownModelPrice(modelId: string): { input: number; output: number } | null {
  const id = (modelId || "").trim();
  if (!id) return null;
  for (const entry of MODEL_PRICES) {
    if (entry.match.test(id)) return { input: entry.input, output: entry.output };
  }
  return null;
}

function findProviderConfig(providerId: string) {
  const raw = (providerId || "").trim();
  if (!raw) return undefined;
  const dashed = raw
    .toLowerCase()
    .replace(/[\s/.]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  for (const id of new Set([raw, normalizeProviderId(raw), dashed, normalizeProviderId(dashed)])) {
    const cfg = getProviderConfig(id);
    if (cfg) return cfg;
  }
  return undefined;
}

/** USD per 1M tokens, input and output (what `estimateCost` needs). */
export type ProviderPricing = Pick<ProviderConfig, "costPerMillionInput" | "costPerMillionOutput">;

function finitePrice(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * `estimateCost` provider lookup (P1-A7):
 *  1. an explicit price argument — an object (`{ costPerMillionInput,
 *     costPerMillionOutput }`, e.g. a custom provider read from the stored
 *     admin config: it is only in the registry once something registered it)
 *     or the legacy positional `(input, output)` numbers;
 *  2. the registry (`PROVIDER_REGISTRY` prices + custom providers registered
 *     through `registerCustomProvider`), also under the normalized id so
 *     `agy` / `River` charge like `antigravity` / `river`;
 *  3. an unknown provider costs 0.
 * The old three-argument signature keeps working unchanged.
 */
export function estimateCost(
  providerId: string,
  promptTokens: number,
  completionTokens: number,
  pricing?: Partial<ProviderPricing> | number | null,
  maybeOutput?: number
): number {
  const explicit =
    typeof pricing === "number"
      ? { costPerMillionInput: pricing, costPerMillionOutput: maybeOutput ?? 0 }
      : pricing;
  const cfg = findProviderConfig(providerId);
  const input = explicit?.costPerMillionInput ?? cfg?.costPerMillionInput ?? 0;
  const output = explicit?.costPerMillionOutput ?? cfg?.costPerMillionOutput ?? 0;
  const prompt = Number.isFinite(promptTokens) && promptTokens > 0 ? promptTokens : 0;
  const completion = Number.isFinite(completionTokens) && completionTokens > 0 ? completionTokens : 0;
  const inputCost = (prompt / 1_000_000) * finitePrice(input);
  const outputCost = (completion / 1_000_000) * finitePrice(output);
  return inputCost + outputCost;
}

/**
 * Upper bound of one request's cost on a provider, used to *reserve* budget
 * before dispatch (P1-C4). Unknown providers / prices reserve nothing.
 */
export function estimateMaxRequestCost(
  providerId: string,
  promptTokens: number,
  outputTokens: number,
): number {
  const cfg = findProviderConfig(providerId);
  if (!cfg) return 0;
  return estimateCost(providerId, promptTokens, outputTokens);
}

/**
 * Minimum time between two KV writes for the same (scope, periodType) on this
 * isolate (KV Free allows 1000 writes/day). Usage below the window stays in a
 * per-isolate pending delta and is folded into the next write.
 *
 * The delta is written on the request that produced it. A bucket rollover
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
/**
 * What this isolate itself wrote for each `<scope>:<periodType>@<period>`.
 *
 * KV is eventually consistent across colos: a read issued in the isolate that
 * just wrote can still get an older copy for a while (the live "usage grows
 * only between verify runs" symptom). The reader adds this local record on top,
 * so a request answered here is visible here immediately. Writes are additive
 * shards, so the local copy never double counts: `readUsageTotal` sums the
 * stored shards and this isolate adds only the slice it cannot yet see.
 */
const ownUsage = new Map<string, UsageRecord>();

/** Test helper: drops the per-isolate write throttle (and any pending usage). */
export function resetUsageThrottle(): void {
  usageThrottle.clear();
  ownUsage.clear();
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
  // The shard belongs to this isolate only, so its read-modify-write cannot
  // race another isolate (P1-C3).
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
  // KV rejects an `expirationTtl` above the platform bound; the monthly value
  // used to be 400 days (34.5M seconds), which made EVERY monthly usage write
  // throw — and the caller swallowed the error, so the count silently never
  // moved (the live symptom). Keep well inside a safe bound.
  const ttl = periodType === "day" ? 35 * 86400 : 90 * 86400;
  try {
    await kv.put(key, JSON.stringify(record), { expirationTtl: ttl });
    // `kv.list` is eventually consistent (worse than `get`), so a reader on
    // another colo may not discover this shard. A stable pointer key names it,
    // and `get` of a known key is reliable: the reader unions the pointer with
    // whatever `list` returns.
    await noteShardPointer(kv, key, periodType);
  } catch (err) {
    // A rejected TTL must not lose the record: write it without one.
    usageErrors.set(`${key}`, { at: Date.now(), message: err instanceof Error ? `${err.name}: ${err.message}` : String(err) });
    await kv.put(key, JSON.stringify(record));
  }
}

/**
 * Writes the pending delta of one throttle entry. The delta is detached from
 * the entry first: a failed write puts it back on a fresh bucket so the next
 * flush retries it, even when the period rolled over in between.
 */
/** Diagnostic view of one principal's usage (`GET /usage/:id?debug=1`). */
export async function inspectUsage(
  env: EnvBindings,
  principalId: string,
): Promise<Record<string, unknown>> {
  const kv = env.OMNI_CACHE;
  if (!kv) return { error: "OMNI_CACHE is not bound" };
  const periods = getCurrentPeriods();
  const out: Record<string, unknown> = {};
  for (const periodType of ["day", "month"] as const) {
    const period = periods[periodType];
    const detail: UsageReadDetail = { prefixes: [], keys: [], perKey: [] };
    const total = await readUsageTotal(kv as unknown as KVNamespace, principalId, periodType, period, detail);
    out[periodType] = {
      period,
      total,
      // What this isolate itself has written for the period (the read floor).
      ownFloor: ownUsageFor(principalId, periodType, period),
      lastWriteError: lastUsageError(principalId, periodType),
      prefixesConsulted: detail.prefixes,
      keysFound: detail.keys,
      perKey: detail.perKey,
    };
  }
  return out;
}

/**
 * Shard pointer: a stable key holding every shard name written for
 * `<base>` (e.g. `usageptr:usage:master:day:2026-12-09`).
 *
 * KV `list` is eventually consistent per colo, so a reader can miss a shard
 * that `get` would return. The writer therefore also records the name under a
 * fixed key; readers `get` that key (reliable) and fall back to `list`.
 */
function shardPointerKey(base: string): string {
  return `usageptr:${base}`;
}

const SHARD_POINTER_MAX = 200;

async function noteShardPointer(kv: KVNamespace, shardKey: string, periodType: string): Promise<void> {
  const base = shardKey.includes(":") ? shardKey.slice(0, shardKey.lastIndexOf(":")) : shardKey;
  const pointerKey = shardPointerKey(base);
  let names: string[] = [];
  try {
    const raw = await kv.get(pointerKey);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) names = parsed.filter((x): x is string => typeof x === "string");
    }
  } catch {
    names = [];
  }
  if (names.includes(shardKey)) return;
  names.push(shardKey);
  if (names.length > SHARD_POINTER_MAX) names = names.slice(-SHARD_POINTER_MAX);
  await kv.put(pointerKey, JSON.stringify(names), {
    expirationTtl: periodType === "day" ? 35 * 86400 : 90 * 86400,
  });
}

/**
 * Records what this isolate has written for `<scope>:<periodType>:<bucket>`.
 * The reader takes the max of the stored sum and this floor, so a delta already
 * visible in KV is never double counted, while a delta whose write has landed
 * but whose copy has not replicated still shows immediately.
 */
function noteOwnUsage(scope: string, periodType: string, bucket: string, delta: PendingUsage): void {
  const key = `${scope}:${periodType}:${bucket}`;
  const base = ownUsage.get(key) ?? emptyUsage();
  ownUsage.set(key, {
    promptTokens: base.promptTokens + delta.promptTokens,
    completionTokens: base.completionTokens + delta.completionTokens,
    totalTokens: base.totalTokens + delta.promptTokens + delta.completionTokens,
    estimatedCostUsd: base.estimatedCostUsd + delta.estimatedCostUsd,
    requestCount: base.requestCount + delta.requestCount,
    lastUpdated: Date.now(),
  });
}

/** This isolate's own written total for a period (empty when none). */
function ownUsageFor(scope: string, periodType: string, bucket: string): UsageRecord | null {
  return ownUsage.get(`${scope}:${periodType}:${bucket}`) ?? null;
}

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
    await flushUsage(kv, usageShardKey(scope, periodType, bucket), periodType, delta);
    noteOwnUsage(scope, periodType, bucket, delta);
    state.lastWrite = Date.now();
  } catch (err) {
    // Failed write: put the delta back so the next flush retries it, and keep
    // the reason visible to `?debug=1` (a silently swallowed KV error is
    // indistinguishable from "the count did not change").
    recordUsageError(scope, periodType, err);
    addPending(state.pending, delta);
    state.lastWrite = 0;
  }
}

/** Last usage write failure per `<scope>:<periodType>` (diagnostic only). */
const usageErrors = new Map<string, { at: number; message: string }>();
function recordUsageError(scope: string, periodType: string, err: unknown): void {
  usageErrors.set(`${scope}:${periodType}`, {
    at: Date.now(),
    message: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
  });
}
/** Exposes the last write failure (diagnostic; never used for control flow). */
export function lastUsageError(scope: string, periodType: string): { at: number; message: string } | null {
  return usageErrors.get(`${scope}:${periodType}`) ?? null;
}

async function addUsage(
  env: EnvBindings,
  principal: AuthPrincipal,
  delta: PendingUsage,
  bucketKey?: string,
): Promise<void> {
  const kv = env.OMNI_CACHE;
  if (!kv) return;
  const scope = bucketKey ?? (principal.kind === "virtual" ? principal.id : "master");
  // Per-key counters shown by `GET /api/admin/virtual-keys`: batched into one
  // KV write per window (see `flushVirtualKeyCounters`).
  if (principal.kind === "virtual") addVirtualKeyUse(principal.id);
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
      writes.push(writePending(kv, scope, periodType, previous));
      usageThrottle.delete(throttleKey);
      state = undefined;
    }
    if (!state) {
      state = { bucket: period, lastWrite: 0, pending: emptyPending() };
      usageThrottle.set(throttleKey, state);
    }
    addPending(state.pending, delta);

    // Every request is written through immediately: usage must be visible as
    // soon as the request answers. (It used to debounce 30 s per isolate, so a
    // read straight after a chat saw the old count — the live "usage not
    // recorded" symptom. The shard-per-isolate write keeps concurrent isolates
    // from overwriting each other, so write volume is not a correctness issue;
    // a failed write is retried from the pending delta.)
    writes.push(writePending(kv, scope, periodType, state));
  }
  // The returned promise covers every KV write this call started: callers
  // `await` it (or hand it to `ctx.waitUntil`), so an isolate freeze after the
  // response can no longer lose the usage (QA-ROUND3 item 1).
  if (writes.length > 0) await Promise.allSettled(writes);
}

const virtualKeyCounterPending = new Map<string, { count: number; lastUsedAt: number }>();
/** Last time persisted per key inside this isolate (spreads the writes). */
const virtualKeyCounterWritten = new Map<string, number>();
/** Stored blob of per-key counters (`vkcounters:v1`), merged by every flush. */
interface VirtualKeyCounterBlob {
  keys: Record<string, { total: number; lastUsedAt: number }>;
}
/** Per key id: counter values this isolate has already added to the stored blob. */
const virtualKeyCounterApplied = new Map<string, { total: number; lastUsedAt: number }>();

function virtualKeyCounterKvKey(): string {
  return "vkcounters:v1";
}

function addVirtualKeyUse(keyId: string): void {
  const now = Date.now();
  const entry = virtualKeyCounterPending.get(keyId) || { count: 0, lastUsedAt: 0 };
  entry.count += 1;
  entry.lastUsedAt = now;
  virtualKeyCounterPending.set(keyId, entry);
}

/**
 * Flushes the dirty per-key request counters to KV (one write for all keys),
 * at most once per `USAGE_WRITE_WINDOW_MS` per isolate. Merges with the stored
 * blob as `stored + pending - alreadyApplied`, so two isolates flushing the
 * same key never overwrite each other's counts.
 */
export async function flushVirtualKeyCounters(env: EnvBindings, force = false): Promise<void> {
  const kv = env.OMNI_CACHE;
  if (!kv || virtualKeyCounterPending.size === 0) return;
  const now = Date.now();
  const dirty = Array.from(virtualKeyCounterPending.entries()).filter(
    ([keyId]) => force || now - (virtualKeyCounterWritten.get(keyId) ?? 0) >= USAGE_WRITE_WINDOW_MS,
  );
  if (dirty.length === 0) return;
  const blob = await readVirtualKeyCounterBlob(kv);
  for (const [keyId, pending] of dirty) {
    const stored = blob.keys[keyId] || { total: 0, lastUsedAt: 0 };
    const applied = virtualKeyCounterApplied.get(keyId) || { total: 0, lastUsedAt: 0 };
    const total = Math.max(0, stored.total + pending.count - applied.total);
    const lastUsedAt = Math.max(stored.lastUsedAt, pending.lastUsedAt, applied.lastUsedAt);
    blob.keys[keyId] = { total, lastUsedAt };
    virtualKeyCounterApplied.set(keyId, { total, lastUsedAt });
    virtualKeyCounterPending.set(keyId, { count: 0, lastUsedAt });
    virtualKeyCounterWritten.set(keyId, now);
  }
  await kv.put(virtualKeyCounterKvKey(), JSON.stringify(blob));
}

async function readVirtualKeyCounterBlob(kv: KVNamespace): Promise<VirtualKeyCounterBlob> {
  const raw = await kv.get(virtualKeyCounterKvKey());
  if (!raw) return { keys: {} };
  try {
    const parsed = JSON.parse(raw) as Partial<VirtualKeyCounterBlob>;
    return { keys: parsed?.keys && typeof parsed.keys === "object" ? parsed.keys : {} };
  } catch {
    return { keys: {} };
  }
}

/**
 * Per-key `totalRequests` / `lastUsedAt` for the admin API: the stored blob
 * plus this isolate's not-yet-written delta. One KV read for all keys.
 * `reset` (manual UI reset) is subtracted from the request count.
 */
export async function loadVirtualKeyCounters(
  env: EnvBindings,
  resets: Record<string, { requestsCount?: number }> = {},
): Promise<Record<string, { requestsCount: number; lastUsedAt?: string }>> {
  const out: Record<string, { requestsCount: number; lastUsedAt?: string }> = {};
  const kv = env.OMNI_CACHE;
  const emptyBlob: VirtualKeyCounterBlob = { keys: {} };
  const blob = kv ? await readVirtualKeyCounterBlob(kv).catch(() => emptyBlob) : emptyBlob;
  // Pending writes for unscoped usage (`recordUsage(null)`, no KV) still show
  // up on the usage page of that id.
  const ids = new Set([...Object.keys(blob.keys), ...virtualKeyCounterPending.keys()]);
  for (const keyId of ids) {
    const storedValue = blob.keys[keyId];
    const pending = virtualKeyCounterPending.get(keyId);
    // Stored blob + this isolate's delta not yet written.
    const base = (storedValue?.total ?? 0) + (pending?.count ?? 0);
    const count = Math.max(0, base - (resets[keyId]?.requestsCount ?? 0));
    const lastUsedMs = Math.max(storedValue?.lastUsedAt ?? 0, pending?.lastUsedAt ?? 0);
    out[keyId] = {
      requestsCount: count,
      lastUsedAt: lastUsedMs > 0 ? new Date(lastUsedMs).toISOString() : undefined,
    };
  }
  return out;
}

/** Test helper: forget pending/known per-key counters. */
export function resetVirtualKeyCounters(): void {
  virtualKeyCounterPending.clear();
  virtualKeyCounterWritten.clear();
  virtualKeyCounterApplied.clear();
}

export async function recordUsage(
  env: EnvBindings,
  principal: AuthPrincipal,
  providerId: string,
  promptTokens: number,
  completionTokens: number,
  /** Prices of a custom provider stored in the admin config (P1-A7). */
  pricing?: Partial<ProviderPricing> | null,
  /** Usage bucket when it differs from the principal (e.g. the custom provider id). */
  bucketKey?: string,
  /**
   * The upstream model id. Used only when neither an explicit price nor a
   * provider price exists: a custom provider saved without rates still records
   * the published price of the model it proxies instead of $0.
   */
  modelId?: string,
): Promise<void> {
  const base = estimateCost(providerId, promptTokens, completionTokens, pricing);
  const fallback = base > 0 ? null : knownModelPrice(modelId || "");
  const cost = base > 0 || !fallback
    ? base
    : (promptTokens / 1_000_000) * fallback.input + (completionTokens / 1_000_000) * fallback.output;
  await addUsage(
    env,
    principal,
    {
      promptTokens,
      completionTokens,
      estimatedCostUsd: cost,
      requestCount: 1,
    },
    bucketKey,
  );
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
export async function recordStreamUsage(
  env: EnvBindings,
  principal: AuthPrincipal | null | undefined,
  providerId: string,
  usage: StreamUsageSummary | { observed?: boolean; promptTokens?: number; completionTokens?: number } | null | undefined,
  /** Prices of a custom provider stored in the admin config (P1-A7). */
  pricing?: Partial<ProviderPricing> | null,
  /** Usage bucket when it differs from the principal (e.g. the custom provider id). */
  bucketKey?: string,
  /** Upstream model id: last-resort price lookup (see `recordUsage`). */
  modelId?: string,
): Promise<void> {
  if (!principal) return;
  const observed = usage?.observed === true;
  const prompt = observed ? Math.max(0, Math.floor(Number(usage?.promptTokens) || 0)) : 0;
  const completion = observed ? Math.max(0, Math.floor(Number(usage?.completionTokens) || 0)) : 0;
  const baseCost = observed ? estimateCost(providerId, prompt, completion, pricing) : 0;
  const streamFallback = baseCost > 0 ? null : knownModelPrice(modelId || "");
  const cost = streamFallback
    ? (prompt / 1_000_000) * streamFallback.input + (completion / 1_000_000) * streamFallback.output
    : baseCost;
  await addUsage(
    env,
    principal,
    {
      promptTokens: prompt,
      completionTokens: completion,
      estimatedCostUsd: cost,
      requestCount: 1,
    },
    bucketKey,
  );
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
  response: Response,
  ctx?: ExecutionContext,
  /** Prices of a custom provider stored in the admin config (P1-A7). */
  pricing?: Partial<ProviderPricing> | null,
  /** Usage bucket when it differs from the principal (e.g. the custom provider id). */
  bucketKey?: string,
  /** Upstream model id: last-resort price lookup (see `recordUsage`). */
  modelId?: string,
): Response {
  if (!principal) return response;
  // The write starts at the end of the stream; `waitUntil` keeps the isolate
  // alive until it lands (`recordStreamUsage` now returns the real promise).
  const record = (summary: unknown) => {
    const done = recordStreamUsage(env, principal, providerId, summary as never, pricing, bucketKey, modelId);
    if (ctx) ctx.waitUntil(done);
    else void done;
  };
  return meterSseUsage(response, { onEnd: record });
}

/** A usable budget limit: a finite, strictly positive number. */
function isPositiveLimit(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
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

/**
 * P1-C2: writes every pending bucket of this isolate right away. Safe to call
 * from any storage/lifecycle path; a failed write leaves the delta queued for
 * the next flush (nothing is dropped). Also flushes the per-key counters.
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
  await flushVirtualKeyCounters(env, true).catch(() => {});
}

/** The configured budget limits posted on a virtual key (undefined = unset). */
export function virtualKeyBudget(virtual: {
  dailyBudgetUsd?: number;
  monthlyBudgetUsd?: number;
} | null | undefined): BudgetConfig {
  return {
    dailyLimitUsd: virtual?.dailyBudgetUsd,
    monthlyLimitUsd: virtual?.monthlyBudgetUsd,
  };
}

export interface BudgetResult {
  response: Response | null;
  /** True when `cleanup` releases reservations the request will not use. */
  hasReservation: boolean;
  cleanup: () => void;
}

/**
 * Caller-side documentation hook for the limit rules:
 * `null`/`undefined` mean "unset" (no limit); `0` is rejected by the admin API
 * (POST/PATCH `/virtual-keys`) and, when seen anyway, blocks (it is not
 * "unlimited"); negative / non-finite stored values are ignored so an old
 * record cannot brick a key.
 *//**
 * Checks the daily/monthly budgets, counting the in-memory pending delta so a
 * burst inside the usage write window is still stopped.
 *
 * `reserve` (optional, USD estimate) is charged against this isolate's pending
 * delta *before* the request dispatches: a concurrent burst that would exceed
 * the limit fails fast (P1-C4). The caller releases it when the request ends
 * without being billed (see `withBudgetReservation`).
 */
export async function checkBudget(
  env: EnvBindings,
  principal: AuthPrincipal,
  budget?: BudgetConfig,
  /** Usage bucket to read when it differs from the principal (e.g. a priced custom provider). */
  bucketKey?: string,
  /** Additional buckets whose spend counts against this principal (custom providers). */
  extraBucketKeys: string[] = []
): Promise<Response | null> {
  if (typeof budget?.dailyLimitUsd === "number" && budget.dailyLimitUsd === 0) {
    return zeroBudgetResponse("Daily");
  }
  if (typeof budget?.monthlyLimitUsd === "number" && budget.monthlyLimitUsd === 0) {
    return zeroBudgetResponse("Monthly");
  }
  const result = await reserveBudget(env, principal, budget, 0, bucketKey, extraBucketKeys);
  result.cleanup();
  return result.response;
}

/** A limit explicitly set to `0` blocks every request (it is not "unset"). */
function zeroBudgetResponse(period: "Daily" | "Monthly"): Response {
  return Response.json(
    { error: { message: `${period} budget exceeded ($0.00)`, type: "budget_exceeded" } },
    { status: 402 },
  );
}

export async function reserveBudget(
  env: EnvBindings,
  principal: AuthPrincipal,
  budget?: BudgetConfig,
  reserveUsd = 0,
  bucketKey?: string,
  extraBucketKeys: string[] = []
): Promise<BudgetResult> {
  const noop = (): BudgetResult => ({ response: null, hasReservation: false, cleanup: () => {} });
  if (!budget) return noop();
  const daily = isPositiveLimit(budget.dailyLimitUsd) ? budget.dailyLimitUsd : undefined;
  const monthly = isPositiveLimit(budget.monthlyLimitUsd) ? budget.monthlyLimitUsd : undefined;
  if (!daily && !monthly) return noop();
  const kv = env.OMNI_CACHE;
  if (!kv) return noop();

  const periods = getCurrentPeriods();
  const scope = bucketKey ?? (principal.kind === "virtual" ? principal.id : "master");
  const reservation = Number.isFinite(reserveUsd) && reserveUsd > 0 ? reserveUsd : 0;

  const exceeds = async (periodType: "day" | "month", limit: number): Promise<boolean> => {
    const stored = (await readUsageTotal(kv, scope, periodType, periods[periodType])).estimatedCostUsd;
    const pending = pendingFor(scope, periodType, periods[periodType]);
    // `recordUsage` with an explicit bucket key adds its delta there (a custom
    // provider's usage bucket, P1-A7): the comparing principal must see it too.
    // Custom providers keep their own usage bucket (their `estimatedCostUsd`
    // lives under the provider id): every one of them belonging to this
    // principal counts against its budget.
    const extraBuckets = [bucketKey, ...extraBucketKeys].filter(
      (key): key is string => Boolean(key) && key !== scope,
    );
    const extraCost = (
      await Promise.all(extraBuckets.map((bucket) => readUsageTotal(kv, bucket, periodType, periods[periodType])))
    ).reduce((sum, record) => sum + record.estimatedCostUsd, 0);
    const extraPending = extraBuckets.reduce(
      (sum, bucket) => sum + pendingFor(bucket, periodType, periods[periodType]).estimatedCostUsd,
      0,
    );
    // KV lags the in-memory delta by up to the throttle window: count both,
    // plus the estimate of the request being admitted right now.
    return stored + pending.estimatedCostUsd + extraCost + extraPending + reservation >= limit;
  };

  const overflow = (message: string): Response =>
    Response.json({ error: { message, type: "budget_exceeded" } }, { status: 402 });

  try {
    if (daily && (await exceeds("day", daily))) {
      return { ...noop(), response: overflow(`Daily budget exceeded ($${daily.toFixed(2)})`) };
    }
    if (monthly && (await exceeds("month", monthly))) {
      return { ...noop(), response: overflow(`Monthly budget exceeded ($${monthly.toFixed(2)})`) };
    }
  } catch {
    // A KV error must not turn into a 500 on the hot path.
    return noop();
  }

  if (reservation === 0) return noop();

  // Reserve in both buckets; the reservation is dropped when the caller cleans
  // up without recording usage (`recordUsage` writes the real cost instead).
  const reserveFor = (periodType: "day" | "month", period: string): ThrottleState => {
    const throttleKey = `${scope}:${periodType}`;
    let state = usageThrottle.get(throttleKey);
    if (!state || state.bucket !== period) {
      state = { bucket: period, lastWrite: state?.lastWrite ?? 0, pending: emptyPending() };
      usageThrottle.set(throttleKey, state);
    }
    state.pending.estimatedCostUsd += reservation;
    return state;
  };
  const reservedDay = reserveFor("day", periods.day);
  const reservedMonth = reserveFor("month", periods.month);
  let released = false;
  const cleanup = () => {
    if (released) return;
    released = true;
    for (const state of [reservedDay, reservedMonth]) {
      state.pending.estimatedCostUsd = Math.max(0, state.pending.estimatedCostUsd - reservation);
      // A reservation left alone produces an empty write: never flush it.
      if (!hasPending(state.pending)) state.pending = emptyPending();
    }
  };
  return { response: null, hasReservation: true, cleanup };
}

/**
 * Runs `dispatch` guarded by budget + a cost reservation + rate limit.
 *
 * Order is deliberate: the budget is checked first, so a request that is
 * refused with 402 does not also burn an RPM from the rate limiter. A request
 * that passes the limiter but is then refused pre-flight (model not routable,
 * no key, ...) hands its RPM back.
 */
export async function enforceBudgetAndRateLimit<R>(
  env: EnvBindings,
  principal: AuthPrincipal,
  budget: BudgetConfig | undefined,
  options: {
    ctx?: ExecutionContext;
    quotaSharingOverride?: boolean;
    /** Pre-flight cost estimate in USD (0 = none). */
    reserveUsd?: number;
    dispatch: () => Promise<R>;
  },
): Promise<R | Response> {
  if (typeof budget?.dailyLimitUsd === "number" && budget.dailyLimitUsd === 0) {
    return zeroBudgetResponse("Daily");
  }
  if (typeof budget?.monthlyLimitUsd === "number" && budget.monthlyLimitUsd === 0) {
    return zeroBudgetResponse("Monthly");
  }
  const reserved = await reserveBudget(env, principal, budget, options.reserveUsd ?? 0);
  if (reserved.response) return reserved.response;
  try {
    return await withRateLimit(env, principal, options.quotaSharingOverride, options.dispatch);
  } finally {
    // The cascade records the real cost itself; the hold only had to exist
    // while the request was in flight.
    reserved.cleanup();
  }
}

export async function getUsageSummary(
  env: EnvBindings,
  principalId: string
): Promise<{ daily: UsageRecord | null; monthly: UsageRecord | null }> {
  const kv = env.OMNI_CACHE;
  if (!kv) return { daily: null, monthly: null };

  const periods = getCurrentPeriods();
  const [dailyRecord, monthlyRecord] = await Promise.all([
    readUsageTotal(kv, principalId, "day", periods.day),
    readUsageTotal(kv, principalId, "month", periods.month),
  ]);
  const dailyRaw = dailyRecord.requestCount > 0 || dailyRecord.totalTokens > 0 ? JSON.stringify(dailyRecord) : null;
  const monthlyRaw =
    monthlyRecord.requestCount > 0 || monthlyRecord.totalTokens > 0 ? JSON.stringify(monthlyRecord) : null;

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
