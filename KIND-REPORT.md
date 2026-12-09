# Multi-kind contract — decision report (branch `fix/multi-kind`, base b6a2222)

## Decision

A model has ONE native kind, decided by the classifier (CLEF brief: clef-omni is
"a decision (classifier) model, NOT a chat model"). **Multi-kind is only an
explicit override whose bitmask carries `CHAT` plus another bit** (P2-R1's
mechanism: `(kind & KIND.CHAT) !== 0`). So:

- `@cf/cloudflare/clef-omni` is **decision-only**: in `?kind=decision`, NOT in
  `?kind=chat`, NOT in the default `/v1/models` (`all` is "the default list
  hides decision/rerank").
- The user's "multi-kind overlap 0" is therefore **correct by contract**, not a
  bug. The overlap only becomes non-zero when someone installs a
  `chat|decision` override.
- The real defect found while proving this: a **partial store** (no
  `model:list:all`, older stores) derived decision models into **`all` → `chat`
  with `kind:1`** — i.e. they appeared in `?kind=chat` labelled `["chat"]` AND
  in `?kind=decision` (a false multi-kind). Fixed in `listEntriesFromStore`.

## Contract sources (quoted)

- `OPENCODE-TASKS-20261203-CLEF.md:12`:
  "`@cf/cloudflare/clef-omni` is a decision (classifier) model, NOT a chat model."
  Feature 8 item 10: "`POST /v1/chat/completions` with a non-`chat` model returns
  a clear 400 naming the model's kind and the right endpoint."
  Feature 7 item 9: "clef-omni gets `kind: "decision"` there, and `/v1/models`
  surfaces it." (surfaces = in the decision list, which is why `decision` is a
  `LIST_ENDPOINT`.)
- `OPENCODE-TASKS-20261208-QA-ROUND3.md:200-202` (P2-R1):
  "`deriveChatList` drop model multi-kind khỏi `?kind=chat` … Fix: dùng
  `(kind & KIND.CHAT) !== 0`." and `:410-411`: "model multi-kind (override) phải
  xuất hiện ở `GET /v1/models?kind=chat`." → multi-kind = an **override**,
  hence a model must opt in; it is not every model.
- `OPENCODE-TASKS-20261208-QA-ALL.md:132` (P1-R1): a documented kind list is
  served by `?kind=` — "`GET /v1/models?kind=embedding` → 200, 14 embedding
  model" — so `?kind=decision` must return the decision models.

## What was wrong (before this commit)

1. **`listEntriesFromStore` (derived lists) filed every meta row into `all`**
   (`out.all.push(frag)` unconditionally) and the route-key fallback used
   `add(bare, KIND.CHAT)`. Result on a store whose only list key is
   `model:list:decision` (or any rule-3 "lists missing" store):
   `all` = `[{id:"cf/@cf/cloudflare/clef-omni", …, kind:1}]` and
   `chat` = the same → the decision model appeared in `?kind=chat` with
   `kinds:["chat"]`, and its pinned id (which lives in no list) was mislabelled.
   That is the false multi-kind, not real data.
2. **`patchLists` left stale fragments** for a multi-kind route after a rebuild:
   a decision route recompiled as `chat|decision` was refreshed in `all`/`chat`
   but kept `kind:32` in `model:list:decision`, so `kinds` disagreed with
   membership.
3. **`annotateFragment` gave `[]`** for a fragment with no `kind` in a chat list
   (`chat` never contributed), instead of `["chat"]` from membership.
4. Tests that encoded the wrong contract: `qa-live-probe.test.ts` asserted a
   `kind:33` clef-omni ("a compiled list entry shows every endpoint it
   answers") — that is legitimate only as the **override** case; renamed and a
   decision-only case added. `models-read-path`/`models-phase5` already match
   the contract and are unchanged.

## What changed

- `src/models/compile.ts`
  - `listEntriesFromStore`: files each model by its KIND bits into every list
    (`all` now = `LIST_BITS.all`, i.e. chat+media; decision/rerank only in their
    own list), and the route-key fallback uses the model's stored `model:meta`
    kind before defaulting to chat. `chat` is still derived from `all` by bit.
  - `fragmentKind` exported; new `fragmentKindWithClass` (no `kind` → classify
    the id) used by `deriveChatList` and the derived `chat` subset.
  - `patchLists`: any list holding a stale copy of a rebuilt route gets the
    current fragment (kinds always agree with membership).
  - New pure diagnostic `listDiagnostics(values)` → id set per kind + `chat`
    overlap per other kind.
- `src/models/routeCache.ts`
  - `annotateFragment`: a fragment with NO `kind` takes `kinds` from list
    membership (chat list included → `["chat"]`); `.kind === 0` no longer
    emits an empty `kinds`.
  - `kindsOf` doc corrected (a decision model's native kind reports
    `["decisions"]`, not both).
- Tests: new `tests/qa-multi-kind-contract.test.ts` (7 tests);
  `tests/qa-live-probe.test.ts` renamed the override test and added the
  decision-only assertion.

## Live expectation after deploy (exact)

For the reported store (290 chat / 20 emb / 4 img / 2 rerank ids,
clef-omni decision):

- `?kind=chat`: **the same 290 ids, none of them `@cf/cloudflare/clef-omni`
  (bare or `cloudflare-ai/@cf/cloudflare/clef-omni`)**; every entry
  `kinds:["chat"]`, `kind_bits:1`.
- `?kind=decision`: **both clef ids** (`clef-omni` and
  `cloudflare-ai/@cf/cloudflare/clef-omni`), each `kinds:["decisions"]`,
  `kind_bits:32`. "decision models listed:0" becomes ≥1 per distinct decision
  model (2 ids after a full sync, which compiles pinned + bare routes).
- `?kind=embedding(s)`: 20 ids, each `kinds:["embeddings"]`, `kind_bits:2`;
  `?kind=image(s)` 4 ids `["images"]`/4; `?kind=rerank` 2 ids `["rerank"]`/64.
- Overlap: `chat ∩ decision = ∅`, `chat ∩ embedding = ∅`, `chat ∩ image = ∅`,
  `chat ∩ rerank = ∅`; `chat ⊆ all`, `all` excludes decision/rerank.
  (After a deploy the KV lists are rebuilt by a full Sync; the read-path fix
  covers a partial store immediately.)
- If an operator adds an override `kind = chat|decision` (33): that id appears
  in BOTH `?kind=chat` and `?kind=decision`, with `kinds:["chat","decisions"]`
  and the overlap equals exactly the override set.

## Tests added (`tests/qa-multi-kind-contract.test.ts`)

1. "a plain decision model is decision-only > compile writes it into ?kind=decision only, never into all/chat"
2. "… > the read path labels it ['decisions'] and leaves ?kind=chat alone" (also embeddings→`["embeddings"]`, rerank→`["rerank"]`)
3. "… > the decision list is stored (so a synced store never falls back for it)" (derived `all`/`chat` exclude clef)
4. "derived lists follow kind bits… > a decision-only store with no model:list:all keeps the decision model out of chat"
5. "… > a label-less decision fragment never becomes a chat model" (kinds from membership: `["chat"]` / `["decisions"]`)
6. "multi-kind is the explicit chat|decision override > an override with kind chat|decision is in BOTH ?kind=chat and ?kind=decision"
7. "… > recompiling a decision-only route as chat|decision refreshes its old decision fragment"

Plus in `tests/qa-live-probe.test.ts`: "a decision-only clef-omni is listed as
decisions, never chat".

Verification run: `npm run typecheck` clean; `vitest run tests/models-*.test.ts
tests/qa-round3-combos-quota.test.ts` → 166 passed; the new suite and the
related `qa-live-probe`, `qa-store-derived-lists`, `qa-round3-readpath`,
`decisions-unify`, `qa-all-models-filter`, `qa-all-p0` suites pass.
(`src/config/buildInfo.ts` is git-ignored; generated locally with
`node scripts/generate-build-info.mjs` — not committed.)

## Residual known limitation

- A **full** list body (`?kind=decision`) still shows combo entries prepended by
  `filterCompiledModelsForPrincipal`, so a restricted key sees combos in every
  kind list (pre-existing, P1-R1 surface; outside this question).
- `listEntriesFromStore` is a heal path (list keys missing): it reads up to 1000
  route keys and does not include the pinned list rows that a full compile
  writes when the bare group name collides — it rebuilds bare ids only; a
  rebuilt `chat` from it can therefore be smaller than the stored one until a
  full Sync rewrites the lists. The kind routing is correct, the pinned
  duplicates are the limitation.
- Nothing live was probed: no miniflare/workerd was run (2 GB box constraint),
  so the counts above are the *expected* result of the contract, not a probe.
