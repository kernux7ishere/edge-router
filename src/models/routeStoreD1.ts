/**
 * Cloudflare D1 backing adapter for compiled model routes (`DictKv`).
 *
 * D1 Free provides 100,000 rows written/day and 5,000,000 rows read/day (vs
 * Workers KV Free's 1,000 writes/day), with atomic UPSERTs and batched writes
 * via `db.batch()`. Because `createD1DictKv(db)` conforms 100% to `DictKv`,
 * any caller with `USAGE_DB` can store compiled routes, `model:meta`,
 * `model:groups`, and `model:list:*` in D1 with ZERO KV writes.
 */

import type { DictKv } from "./dict";

/** Maximum bind parameters per `WHERE key IN (...)` query (SQLite limit is 100). */
export const D1_IN_CHUNK_SIZE = 90;
/** Maximum statements per `db.batch()` write chunk. */
export const D1_BATCH_WRITE_CHUNK_SIZE = 90;

const CREATE_MODEL_STORE_SQL = `CREATE TABLE IF NOT EXISTS model_store (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
)`;

const UPSERT_SQL = `INSERT INTO model_store (key, value, updated_at)
VALUES (?1, ?2, ?3)
ON CONFLICT (key) DO UPDATE SET
  value = excluded.value,
  updated_at = excluded.updated_at`;

let initializedDbs = new WeakSet<object>();
let schemaInflight = new WeakMap<object, Promise<void>>();

/** Auto-bootstraps the `model_store` table once per isolate/binding. */
export async function ensureModelStoreSchema(db: D1Database): Promise<void> {
  const key = db as unknown as object;
  if (initializedDbs.has(key)) return;
  const inflight = schemaInflight.get(key);
  if (inflight) return inflight;
  const task = (async () => {
    try {
      await db.prepare(CREATE_MODEL_STORE_SQL).run();
      initializedDbs.add(key);
    } finally {
      schemaInflight.delete(key);
    }
  })();
  schemaInflight.set(key, task);
  return task;
}

/** Clears the per-isolate schema bootstrap cache (for tests). */
export function resetModelStoreSchemaCache(): void {
  initializedDbs = new WeakSet<object>();
  schemaInflight = new WeakMap<object, Promise<void>>();
}

export interface D1DictKv extends DictKv {
  putMany(entries: Array<[string, string]>): Promise<void>;
  delete(key: string): Promise<void>;
  list(options?: {
    prefix?: string;
    limit?: number;
  }): Promise<{ keys: Array<{ name: string }>; list_complete: boolean }>;
}

/**
 * Wraps a D1 database binding in the `DictKv` interface backed by `model_store`.
 *
 * Supports:
 *  - `get(key)` single-key lookup
 *  - `get(keys[], "text"?)` batched `WHERE key IN (...)` chunked ≤ 90 params
 *  - `put(key, value)` atomic UPSERT (`INSERT ... ON CONFLICT DO UPDATE`)
 *  - `putMany(entries)` chunked `db.batch()` atomic UPSERTs
 *  - `delete(key)` & `list({ prefix, limit })` for full KVNamespace parity
 */
export function createD1DictKv(db: D1Database): D1DictKv {
  async function getSingle(key: string): Promise<string | null> {
    await ensureModelStoreSchema(db);
    const row = await db
      .prepare("SELECT value FROM model_store WHERE key = ?1")
      .bind(key)
      .first<{ value: string }>();
    return row && typeof row.value === "string" ? row.value : null;
  }

  async function getBatch(keys: string[]): Promise<Map<string, string | null>> {
    const out = new Map<string, string | null>();
    if (keys.length === 0) return out;
    await ensureModelStoreSchema(db);
    for (const k of keys) out.set(k, null);
    const unique = Array.from(new Set(keys));
    for (let i = 0; i < unique.length; i += D1_IN_CHUNK_SIZE) {
      const slice = unique.slice(i, i + D1_IN_CHUNK_SIZE);
      const placeholders = slice.map((_, idx) => `?${idx + 1}`).join(", ");
      const sql = `SELECT key, value FROM model_store WHERE key IN (${placeholders})`;
      const res = await db.prepare(sql).bind(...slice).all<{ key: string; value: string }>();
      for (const row of res.results ?? []) {
        if (row && typeof row.key === "string" && typeof row.value === "string") {
          out.set(row.key, row.value);
        }
      }
    }
    return out;
  }

  function get(key: string): Promise<string | null>;
  function get(keys: string[]): Promise<Map<string, string | null>>;
  function get(keys: string[], type: "text"): Promise<Map<string, string | null>>;
  function get(
    keyOrKeys: string | string[],
    _type?: "text",
  ): Promise<string | null> | Promise<Map<string, string | null>> {
    return Array.isArray(keyOrKeys) ? getBatch(keyOrKeys) : getSingle(keyOrKeys);
  }

  async function put(key: string, value: string): Promise<void> {
    await ensureModelStoreSchema(db);
    await db.prepare(UPSERT_SQL).bind(key, value, Date.now()).run();
  }

  async function putMany(entries: Array<[string, string]>): Promise<void> {
    if (entries.length === 0) return;
    await ensureModelStoreSchema(db);
    const now = Date.now();
    // Deduplicate by key (last write wins) before issuing a batch.
    const deduped = new Map<string, string>();
    for (const [k, v] of entries) deduped.set(k, v);
    const list = Array.from(deduped.entries());
    for (let i = 0; i < list.length; i += D1_BATCH_WRITE_CHUNK_SIZE) {
      const slice = list.slice(i, i + D1_BATCH_WRITE_CHUNK_SIZE);
      await db.batch(slice.map(([k, v]) => db.prepare(UPSERT_SQL).bind(k, v, now)));
    }
  }

  async function del(key: string): Promise<void> {
    await ensureModelStoreSchema(db);
    await db.prepare("DELETE FROM model_store WHERE key = ?1").bind(key).run();
  }

  async function list(options?: {
    prefix?: string;
    limit?: number;
  }): Promise<{ keys: Array<{ name: string }>; list_complete: boolean }> {
    await ensureModelStoreSchema(db);
    const limit = Math.max(1, Math.min(options?.limit ?? 1000, 10_000));
    const prefix = options?.prefix ?? "";
    let rows: Array<{ key: string }>;
    if (prefix) {
      const endPrefix = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
      const res = await db
        .prepare("SELECT key FROM model_store WHERE key >= ?1 AND key < ?2 ORDER BY key ASC LIMIT ?3")
        .bind(prefix, endPrefix, limit + 1)
        .all<{ key: string }>();
      rows = res.results ?? [];
    } else {
      const res = await db
        .prepare("SELECT key FROM model_store ORDER BY key ASC LIMIT ?1")
        .bind(limit + 1)
        .all<{ key: string }>();
      rows = res.results ?? [];
    }
    const list_complete = rows.length <= limit;
    const keys = rows.slice(0, limit).map((row) => ({ name: row.key }));
    return { keys, list_complete };
  }

  return {
    get,
    put,
    putMany,
    delete: del,
    list,
  };
}
