# Usage visibility: diagnostic report

Branch `fix/usage-visibility` (base `b6a2222`). Scope: usage writes and the
`GET /api/admin/usage` read path.

## What the read path actually does (verified, unchanged)

| | Key |
|---|---|
| Write (`writePending` → `flushUsage`) | `usageShardKey(scope, periodType, bucket)` = `usage:<scope>:<periodType>:<period>:<isolateId>` |
| Read (`readUsageTotal`) | `usageKey(scope, id, period)` = `usage:<scope>:<id>:<period>`, then `kv.list({ prefix: base })` keeps `base` and `base:*`, then one batched `getMany` |

- The odd call `usageShardKey(scope, periodType, bucket)` maps onto
  `usageKey(scope, id, period)` with `id = periodType` (`day`/`month`) and
  `period = bucket` (`2026-12-09`/`2026-12`). **It is consistent**: the reader is
  called as `readUsageTotal(kv, scope, "day", "2026-12-09")`, so its prefix is
  exactly `usage:<scope>:day:2026-12-09`, which every shard of that period
  starts with. There is **no layout mismatch**.
- Reads and writes both use `OMNI_CACHE` (lines 378 and 832 of
  `costTracker.ts`). There is **no OMNI_KEYS / OMNI_CACHE split**.
- `GET /api/admin/usage` and `/usage/:keyId` have **no cache**; they call
  `getUsageSummary` directly (after `flushPendingUsage`). `getAdminConfig` only
  caches the config document (5 s, per isolate), not usage. A stale config can
  only hide a *new* key from the list for a few seconds, not freeze a count.
- The `ownUsage` floor is consulted (`readUsageTotal(..., "day")` from
  `getUsageSummary`) and is keyed `(scope, periodType, period)` consistently with
  `noteOwnUsage`. It is redundant on a correct store (it is a `max`, so it
  cannot override a larger stored sum) but harmless.
- Virtual keys: `recordUsage` uses `scope = principal.id` for
  `kind === "virtual"`, and both admin usage routes query by `vk.id || key`
  (the exact string). The chat path reaches `recordUsage` with the principal
  for non-stream (`cascade.ts` ~line 697) and stream (`meterStreamResponse`).
  A `vi.resetModules()` test with a fresh reader returns the virtual key's
  record, non-null.

**Conclusion:** the read path is sound. A test that only resets module state
(keeping the KV map) and reads back a written delta **passes before any fix**, so
there was nothing to correct there. The live symptoms came from code the earlier
fixes did not touch, i.e. from **write-side gaps** that made the count not move.

## Root causes found and fixed

### 1. Deterministic (non-stream) requests served from the response cache recorded nothing

`dispatchWithCascade` checked `getCachedResponse` and returned the cached
response before any accounting. `isRequestCacheable` is true for non-stream
requests with `temperature <= 0.1` (the default is 1, but a caller sending 0 or
0.05 is cached), and the first identical request stores the answer. Every later
identical chat was served without a write, so `requestCount` stayed flat while
a *different* prompt (a cache MISS) incremented it. That is exactly the live
pattern: "flat after a chat, grew only between runs" (different prompts between
runs) with non-zero cost (the cached body carries its original `usage`).

Fix (`cascade.ts`): a cache HIT now records one served request for the
principal, with the cached body's `usage` tokens and the provider resolved from
the cached upstream model (`cachedProviderId`). Cost is priced like a miss.

### 2. Read-path and native streaming writes could be frozen

`recordRequestUsage` (compiled read path, native media, decisions) was
fire-and-forget and also skipped `ctx.waitUntil` entirely when no `ctx` was
handed in (the early `return`). The non-chat streams are returned untouched
(the body is not metered), so their usage is recorded only once the response
has already been returned — the exact window in which an isolate can freeze.

Fix (`cascade.ts`): `recordRequestUsage` always registers the write with the
execution context and returns the promise, so callers can `await` it.

### 3. Robustness: the meter closes the upstream reader on normal end

`meterSseUsage.finish()` now cancels the source reader. It is a no-op on an
already-closed body; it makes the "stream ended" path deterministic (the answer
is recorded exactly once, with the final decoded text folded in). It keeps
`onEnd` firing exactly once.

## Tests

`tests/qa-usage-visibility.test.ts`:

- `a chat is visible to the very next GET /api/admin/usage > non-stream: the
  immediate admin read shows the incremented count` — pins the basic rule on
  the current code (passes; would fail on the pre-fix cache/deferred builds).
- `a chat is visible to the very next GET /api/admin/usage > stream: the usage
  chunk is delivered when upstream closes, and the immediate admin read shows 1`
  — a pull-gated upstream whose terminating chunk carries `usage`; all bytes
  reach the client and the next admin GET reads 1.
- `a written delta is visible from a fresh module state (a different isolate) >
  getUsageSummary returns the delta written by another isolate` — writer module
  reset (`vi.resetModules()`) before the read.
- `a served answer counts as a request even when it comes from the response
  cache > a cache HIT records one request with the cached answer's tokens` —
  **fails before the fix, passes after** (root cause 1).
- `a virtual key's usage is non-null after a chat > records under the key's id
  and the immediate admin read shows it` — both `/usage/:id` and `/usage`.

Existing `tests/qa-20261208-cost-usage.test.ts`, `qa-virtual-key-usage.test.ts`
and `qa-round3-usage.test.ts` still pass.

Pre-existing (not from this change, fail on the base too):
`tests/usage-and-ratelimit.test.ts > recordUsage write throttle` — two tests
assert the removed 30 s debounce.

## Live-only mechanisms I could not simulate

- **Response-cache HIT in production.** `caches.default` does not exist in the
  Node test runtime; the new test stubs it. Whether the live chats were
  actually cacheable (`temperature <= 0.1`, identical body) depends on the
  client; if they were, this is the mechanism.
- **Real cross-colo KV replication.** The `ownUsage` floor and the shard
  `list` are correct in tests; whether a read in a different colo sees a shard
  within ~45 s is a property of Cloudflare's KV, not of this code. A write can
  never be forced to be visible in *another* colo before KV replicates.
- **The deployed build.** `/tmp/opencode/live-check/index.js` is built at
  `c4a86eb`, whose reader has no `ownUsage` floor and whose non-stream write is
  `ctx.waitUntil(record)` after the response. Live was therefore testing older
  code; the current `src` is materially different.
