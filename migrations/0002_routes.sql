-- EdgeRouter compiled model & route storage (D1 Free: 100,000 rows written/day vs KV 1,000 writes/day).
-- Stores `model:meta`, `model:groups`, `model:route:*`, `model:list:*`, `model:synced`, and `dict:state`
-- behind the `DictKv` interface with zero KV writes.

CREATE TABLE IF NOT EXISTS model_store (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_model_store_updated_at
  ON model_store (updated_at);
