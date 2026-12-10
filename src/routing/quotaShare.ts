// In-isolate fixed-window request quota tracker with bounded memory.

import type { EnvBindings } from "@/types/provider";

export type QuotaShareConfig = {
  maxRequests: number;
  windowSeconds: number;
  policy: "burst" | "smooth";
};

export type QuotaEvaluation = {
  allowed: boolean;
  remaining: number;
  resetAt: number;
};

type BucketRecord = {
  used: number;
  startedAt: number;
  windowMs: number;
};

const DEFAULT_MAX_REQUESTS = 100;
const DEFAULT_WINDOW_SECONDS = 60;
const MAX_TRACKED_BUCKETS = 2048;

const buckets = new Map<string, BucketRecord>();

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function resolveQuotaConfig(env: EnvBindings): QuotaShareConfig {
  return {
    maxRequests: parsePositiveInt(env.QUOTA_MAX_REQUESTS, DEFAULT_MAX_REQUESTS),
    windowSeconds: parsePositiveInt(env.QUOTA_WINDOW_SECONDS, DEFAULT_WINDOW_SECONDS),
    policy: env.QUOTA_POLICY === "smooth" ? "smooth" : "burst",
  };
}

function evictExpiredBuckets(now: number): void {
  if (buckets.size <= MAX_TRACKED_BUCKETS) return;
  for (const [id, rec] of buckets) {
    if (now - rec.startedAt >= rec.windowMs) {
      buckets.delete(id);
    }
  }
  while (buckets.size > MAX_TRACKED_BUCKETS) {
    const oldest = buckets.keys().next().value;
    if (oldest === undefined) break;
    buckets.delete(oldest);
  }
}

export function evaluateQuotaShare(apiKeyId: string, env: EnvBindings): QuotaEvaluation {
  const cfg = resolveQuotaConfig(env);
  const now = Date.now();
  const windowMs = cfg.windowSeconds * 1000;

  let record = buckets.get(apiKeyId);
  if (!record || now - record.startedAt >= windowMs) {
    record = { used: 0, startedAt: now, windowMs };
    buckets.set(apiKeyId, record);
    evictExpiredBuckets(now);
  } else {
    record.windowMs = windowMs;
  }

  return {
    allowed: record.used < cfg.maxRequests,
    remaining: Math.max(0, cfg.maxRequests - record.used),
    resetAt: record.startedAt + windowMs,
  };
}

export function recordQuotaShareUsage(apiKeyId: string, _tokensOrRequests = 1): void {
  const record = buckets.get(apiKeyId);
  if (record) record.used += 1;
}
