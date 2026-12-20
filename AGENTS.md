# EdgeRouter — Repo Rules, Optimization Algorithms & Bug Playbook

## 1. Hard Operational Rules
- **Lockfile sync (`package.json` + `bun.lock`)**: Cloudflare Workers Builds runs `bun install --frozen-lockfile`. Every commit that modifies `package.json` **must** regenerate and include `bun.lock` via `bun install` in the same commit. Never commit `package.json` without the matching `bun.lock`.
- **Verification before push**: Run `npm run typecheck` (both worker and web `tsconfig`) and targeted `npx vitest run <test>` checks. On low-RAM hosts (2 GB, no swap), run Vitest with `--maxWorkers=1` or targeted test files instead of full parallel runs.
- **Deploy path**: Push to `main` on GitHub so Cloudflare Workers Builds deploys automatically. Do not run `wrangler deploy` directly from Lightsail.
- **Secrets & live KV**: Never commit, log, or paste API keys, tokens, or real KV values. Never mutate production credentials/keys without explicit instruction.
- **No unapproved cron/services**: Do not add Cron triggers (`[triggers] crons`) or re-enable disabled sidecar services without explicit user approval.
- **Live preview QA required**: Unit tests alone are never sufficient to merge. Changes touching routing, auth, `/v1/models`, or KV/D1 must pass live QA on a preview Worker sharing production KV/D1 before merging to `main`.

## 2. Architecture (`main`) & Production KV / D1 / DO Data Contracts (NEVER BREAK)
- **Production `main` layout (`src/`)**: `routing/` (cascade, largeBody, largeFastPath, rawBody, strategies, latency, circuitBreaker, rateLimiter, keyPool, usageD1, costTracker, neuronGuard, streamUsage, responseCache, egress, errorScope), `models/` (classify, compile, dict, normalize, readPath, routeCache, routeStoreD1, kvBatch), `adapters/` (openai-compatible, anthropic, gemini, antigravity, cloudflare-ai, moderation, audio, images, responses, toolEmulation, sseStream), `admin/` (routes, store, auth, cors, modelDiscovery, providerTest, quotaTracker), `search/` (dispatcher, fetchCascade, firecrawl, extras, jina, tavily, serper), `decisions/`, `moderation/`, `oauth/`, `config/`, `mcp/`.
- **Do NOT treat experimental branches (e.g. `rewrite/clean-v3`) as source of truth** — `main` is the canonical production codebase.
- **`admin:config` (`OMNI_KEYS`, v4 + `_seq` CAS lock)**:
  - `virtualKeys` is keyed **by token** (`cfg.virtualKeys[token]`, where `vk.id === token`, ISO `createdAt`, `totalRequests`, no separate `vk.key` field). Fast-propagation overlay is `admin:key:<token>` (O(1) `kv.get`, 24h TTL).
  - `customProviders` stores custom providers (`id`, `name`, `baseUrl`, `apiKeys`, `protocol`, `models`, ...). Built-in providers must NOT allow endpoint overrides (`providerBaseUrls` is legacy fallback only).
  - `searchConfig` stores `searchOrder`, `disabledSearchProviders`, `fetchOrder`, `disabledFetchProviders` (plus legacy `activeProvider`).
  - Credentials live in `credentials_<providerId>` (JSON array) with dual-write fallback `keys_<providerId>` (CSV).
- **Compiled Model Store (`OMNI_KEYS` / D1 `model_store`)**:
  - `model:list:<endpoint>` stores a JSON array of **pre-serialized JSON object strings** (`owned_by: "router"`, no `provider` field). Never treat `owned_by === "router"` as a provider ID.
  - `model:route:<name>`, `model:meta` (compact tuple `[kind, caps, ctx, src, v]`), `model:groups`, `model:synced`, `dict:state`.
- **D1 (`USAGE_DB` / `DB`)**: `usage_buckets`, `virtual_key_counters`, `model_store`, `ai_neurons_daily`.
- **Durable Object**: `EgressDO` (`EGRESS` binding, `wnam` default for Gemini).

## 3. Cloudflare Workers Free-Tier Optimization Algorithms (DO NOT REGRESS)
Free-tier limits: **10ms CPU/request**, **1,000 KV writes/day**, **100,000 D1 rows written/day**.

1. **Module-Level Isolate Caching (NEVER `WeakMap(env.*)`)**:
   - In `workerd`, `env.OMNI_KEYS` / `env.OMNI_CACHE` / `env.DB` are fresh binding proxies on every request, so `WeakMap(kv)` misses 100% of the time across requests.
   - Always use module-level isolate caches with a `VITEST` binding-reference guard (`isTestEnv && lastKvRef !== kv`) so unit tests stay isolated.
2. **Single `admin:config` Load Per Request**:
   - Auth middleware loads `cfg` once (5s isolate cache, zero `structuredClone` on read path) and shares it via `c.set("adminConfig", cfg)` to all downstream middlewares/handlers.
3. **Zero-Parse `/v1/models` Hot Path (`src/models/routeCache.ts` + `src/models/readPath.ts`)**:
   - Never `JSON.parse()` every fragment in `model:list:*` (425+ items exceeds 10ms CPU).
   - Assemble `{"object":"list","data":[...]}` by joining raw pre-serialized fragment strings, cache 60s in isolate memory + Cloudflare `caches.default` (via `ctx.waitUntil`), and use batched KV reads (`src/models/kvBatch.ts`) instead of sequential `kv.get()` loops.
4. **Large-Body Streaming Fast Path (`src/routing/largeFastPath.ts` + `src/routing/largeBody.ts` + `src/routing/rawBody.ts`)**:
   - Triggered when `Content-Length > LARGE_BODY_THRESHOLD_BYTES` (default 256 KiB).
   - Uses lightweight top-level JSON scanning (`peekModelName` / `rawBody` splicer) without full `JSON.parse`/`JSON.stringify` of nested `messages`/base64.
   - If `HEAVY_FALLBACK_URL` is set and the payload needs heavy processing (gateway fields or oversized), forwards verbatim to `HEAVY_FALLBACK_URL`.
   - Otherwise rewrites `"model"` in-place on the raw string and streams directly upstream.
   - Never `.clone()` `ReadableStream` bodies; stream metering (`src/routing/streamUsage.ts`) uses a single `TransformStream` buffering partial SSE lines across chunks and writes usage via `ctx.waitUntil`.
5. **Zero-Parse `models.dev` Dictionary (`src/models/dict.ts`)**:
   - Never `JSON.parse()` the full `models.dev/models.json` (~569 KB, ~4.2ms CPU).
   - Cache raw text 24h in Cloudflare `caches.default`; locate keys via `String.indexOf()` + brace-matching `matchObjectEnd` to parse only the single matched object.
   - Cap lookups at `DICT_MAX_TARGETS = 5` per attempt; record `dict:state` **before** fetching to prevent crash retry loops.
6. **KV Write Conservation**:
   - Usage writes go to D1 (`src/routing/usageD1.ts`: `usage_buckets`, `virtual_key_counters`), with daily Workers AI Neuron guard (`src/routing/neuronGuard.ts`: `ai_neurons_daily`).
   - Circuit breakers (`src/routing/circuitBreaker.ts`) do **0 KV writes** on healthy requests; 429 key/target cooldowns stay in isolate memory; rate limiter (`src/routing/rateLimiter.ts`) caches exceeded windows in isolate memory.
   - Route compiler (`src/models/compile.ts`) dirty-diffs before writing (a full built-in sync costs ~344 KV puts ≈ 34% of daily Free quota → prefer per-provider sync; unchanged re-sync writes 0 routes).
7. **Routing, Penalties & Bounded Timeouts**:
   - 10 strategies (`src/routing/strategies.ts` + `src/routing/latency.ts`: `priority`, `round-robin`, `p2c`, `lowest-cost`, `least-used`, `weighted`, `lkgp`, `session-affinity`, `random`, `auto-combo` via EWMA TTFT).
   - Scoped penalties (`src/routing/errorScope.ts`): 401/403/429 cools down the key, 404/unsupported skips the model, 502/503/timeout trips the provider circuit.
   - Search HTTP timeout is `8000ms`; total cascade timeout is bounded by `CASCADE_TIMEOUT_MS` (default `45000ms`).

## 4. Historical Production Bugs & Root-Cause Fixes (DO NOT REINTRODUCE)
- **`kv.get(key, { cacheTtl: 0 })` throws in `workerd`**: Cloudflare requires `cacheTtl >= 30`. Always wrap `{ cacheTtl: 0 }` in `try/catch` and fall back to plain `kv.get(key)`. Never swallow the error into `null` or overwrite the config cache with an empty default config.
- **`models.dev` prefix mismatch**: `models.json` keys every model as `"vendor/model"` (e.g. `"google/gemini-2.5-pro"`, `"minimax/minimax-m3.1-flash"`). Exact `"<key>"` search misses bare names (`gemini-2.5-pro`) and mismatched vendor prefixes (`minimaxai/minimax-m3.1-flash`). Always fall back to suffix matching `"/<canon>\""` walking back across vendor chars to the opening quote.
- **Firecrawl `HTTP 410 Gone`**: Firecrawl shut down `/v1/search` and `/v1/scrape`. Must use `/v2/search` (reading `payload.data.web[]`) and `/v2/scrape`.
- **`/v1/messages` streaming error masking**: Upstream 400/402/429/502 errors with `stream: true` previously returned `200 text/event-stream`. Always preserve real HTTP error statuses and return `400` on empty/malformed bodies.
- **SSE split-chunk & multi-event usage loss**: Usage JSON at the end of an SSE stream can split across chunks or share a chunk with other events. Always buffer incomplete lines in `TransformStream` and scan every `data:` line.
- **Usage visibility & billing gaps**: Always record usage for cached completions, read-path responses, and large-body fast-path (`Math.ceil(rawBody.length / 4)` fallback); record custom-provider chats under the **caller principal** (not provider ID); fall back to model-based pricing when a custom provider has 0 configured rates.
- **Special-kind routing**: Moderation guard models (`llama-guard-4-12b`, `llama-prompt-guard-2-*`) live on **Groq** (not Workers AI) and route via `POST /v1/moderations`; `clef-omni` is decision-only (`POST /v1/decisions`). Keep all backend `kind` classifications (`tts`, `stt`, `embedding`, `image`, `rerank`, `moderation`, `decision`) intact even when hidden from dashboard UI.
- **Security & SSRF**: Strict CORS allowlist (reject suffix spoofing like `example.com.evil.com`); `validateOutboundUrl` blocks metadata IP (`169.254.169.254`) and `file://`; redact echoed Bearer tokens and `?key=AIza...` in test errors; missing `/providers/*.png` must return `404` (not `200` SPA HTML).
- **Dashboard & CLI Tools invariants**:
  - Built-in providers have no endpoint override (UI or API); only Custom Compatible providers edit `baseUrl`.
  - CLI Tools keep independent state per tool (`opencode`, `claude`, `deepseek-tui`, `codex`), scope & auto-load restricted API keys, map fixed-slot tools explicitly (Claude Code 4 slots; DeepSeek/Codex 1 slot), expand `provider/*` to concrete models in snippets (never emit `provider/*`), and mask auth tokens in preview while Copy copies the real token.
