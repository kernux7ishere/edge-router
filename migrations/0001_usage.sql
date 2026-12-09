-- EdgeRouter usage storage (D1 Free: 100,000 rows written/day vs KV 1,000 writes/day).
-- One row per principal (master / virtual key id) per day or month, updated via atomic UPSERT.
-- Rows older than 90 days are pruned lazily on writes.

CREATE TABLE IF NOT EXISTS usage_buckets (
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
);

CREATE INDEX IF NOT EXISTS idx_usage_buckets_prune
  ON usage_buckets (period_type, period);

CREATE TABLE IF NOT EXISTS virtual_key_counters (
  key_id TEXT PRIMARY KEY,
  total_requests INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER NOT NULL DEFAULT 0
);
