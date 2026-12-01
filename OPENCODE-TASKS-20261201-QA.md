# OPENCODE-TASKS-20261201-QA — EdgeRouter bug fixes from 2026-12-01 QA (REMAINING ITEMS ONLY)

Context: QA pass on https://api.caelestia.ccwu.cc/ on 2026-12-01 (API + dashboard
walkthrough). Round 1 (Bugs 1-6, Minors 1-2) and most of Round 2 (Bugs 7, 8, 12,
Minors 3-6) were already fixed in commit 5c375d5 and deployed — those items have been
REMOVED from this brief so they are not re-done. Only the items below remain. Fix them
in this repo (/home/admin/gateways/edge-router). Do NOT deploy, push, or commit.
Typecheck + tests must pass.

## Round 2 — deep function-by-function QA (2026-12-01 20:15–20:21 +07)

A second, function-by-function pass over every sidebar section (Endpoint & Key,
Providers list + detail pages, Proxy Pools, Combos, Usage, Quota, CLI Tools, Settings).
Verified working: all 9 endpoints + copy buttons; 4 virtual keys (edit/create forms,
picker with 531 models / 4 combos / wildcards); provider search + status/type filters;
River model test river/deepseek-ai/DeepSeek-V4.1-Flash-1017 PASSED (1051ms, OK); one
Pollinations model toggle off→on restored; Quota Refresh All + auto-refresh (60s);
all 7 CLI Tools Configure dialogs; Settings dropdowns + Test Search via Tavily
(2298ms, 6 results). Nothing was created/deleted/rotated; every form was cancelled.
New bugs below (in addition to Bugs 1–6 + Minors 1–2 above).

### Bug 9 — Proxy Pools Deploy Relay menu doesn't close on Escape/click-outside; Cloudflare Worker item text overlaps; menu opens shifted to the left
Symptom: on /proxy-pools, the Deploy Relay dropdown (Node.js / Docker VPS / Cloudflare
Worker) does NOT close on Escape or on clicking elsewhere — it only closes by clicking
the Deploy Relay button again. The Cloudflare Worker item renders as "Direct relay
only; cannot dial HTTP/SOCKS5Open deployment guide" — the link is jammed against the
description. Update 2026-12-01 20:53 (screenshot): when the Deploy Relay button is
clicked, the dropdown menu opens shifted to the LEFT — its left edge lands at the
viewport's left edge, not aligned under the button, and it overlaps the relay-URL card
below it.
Fix: close the menu on Escape and on outside click (standard dropdown behavior); fix
the menu-item layout so the description and the link don't overlap; anchor the menu to
the button (left edge aligned with the button's left edge, or right-aligned to the
button's right edge) and keep it within the viewport — it must not overlap the content
below. Note: the Proxy Pools page is not in the cell copy (~/workspace/gateways/
edge-router has no "proxy" matches) — the deployed code is newer; find the page in the
deployed version.
Acceptance: Escape and outside click close the menu; the Cloudflare Worker item reads
cleanly with the link separated from the description.

### Bug 10 — Settings "Provider Circuit Breakers" switch flashes ON on first load before settling OFF
Symptom: on first load of /settings, the Provider Circuit Breakers switch briefly
renders ON (checked) then flips to its true OFF state once config loads (confirmed
across repeated views; settled state is OFF, consistent with /usage).
Root cause: the switch is rendered with a default checked=true (or uncontrolled
default) before the admin config arrives.
Fix: don't render the switch as checked before the config loads — render a loading
skeleton/disabled state, or default to unchecked until the value arrives.
Acceptance: on first load the switch never shows ON when the stored value is OFF.

### Bug 11 — CLI Tools Model/Combo dropdown mixes ID formats and shows only a subset of models
Symptom: in the CLI Tools Configure dialogs, the Model/Combo dropdown lists
cloudflare-ai models WITHOUT the prefix (@cf/meta/...) while river/, coa/, kh/ and
pollinations/ models keep theirs; and the dropdown lists only ~37 entries (4 combos +
~33 models) out of 531 enabled models — not the full catalog.
Root cause: the dropdown source mixes the raw @cf model ids with the canonical
prefixed ids (same root cause as Bug 1), and it is capped/truncated instead of
searching the full catalog.
Fix: use the canonical prefixed ids everywhere in the dropdown (same as Bug 1), and
make it search the full model catalog (search-as-you-type) instead of a hard ~37-entry
list.
Acceptance: every entry in the dropdown uses the canonical prefixed id, and any enabled
model can be found via the dropdown search.

## Round 3 — GitHub provider "Test Models" (2026-12-01 20:27–20:28 +07)

The user ran "Test Models" on the GitHub Copilot provider (39 models, synced upstream).
Most models failed with 400 other_error {"error":{"message":"The requested model is not
supported."...}}; only github/copilot-search-a (606ms, OK) and github/copilot-search-b
(648ms, OK) passed. Live-verified via the router chat API with the box-stored key:
github/gpt-5.3-codex → 502 cascade_exhausted (attempt status 400); github/copilot-search-a
→ 200 with a real answer. So the failure is real (not a test-only artifact).

### Bug 13 — "Test Models" shows nothing until ALL models finish (no incremental results); and it only tests the first 12 models
Symptom: clicking Test Models shows no per-model result until the whole batch finishes
(the user watched the list stay blank, then all badges appeared at once). Also, only the
first 12 models are tested: the endpoint caps targetModels at 12 (slice(0, 12)), so a
39-model provider never gets fully tested in one click (the 13th model, eagle-bald, had
no result).
Root cause: server src/admin/routes.ts POST /providers/:id/test-models (~line 781) tests
models SEQUENTIALLY in a for loop (await executeDirectProviderTest per model, up to
12s each) and returns a single JSON {ok, results} only after the loop finishes; it
caps targetModels with slice(0, 12). Client web/src/pages/ProviderDetailPage.tsx
handleTestModels (~line 347) awaits the whole response and only then calls
setTestResults(map) with all results at once.
Fix: (a) stream results incrementally — change the endpoint to Server-Sent Events
(send each model's result as soon as it finishes) and change handleTestModels to
consume the stream and update testResults per result, so each row's badge appears the
moment that model finishes; (b) test models concurrently with a bounded concurrency
(e.g. 4–6 at a time) instead of strictly sequentially, so the total time drops; (c)
lift/loop the 12-model cap so "Test All" actually covers all models on the provider
(test in batches if a cap is needed server-side, streaming each batch). Keep the
single-model test path unchanged.
Acceptance: clicking Test Models shows each model's badge (OK/ms or error) as soon as
that model finishes, without waiting for the rest; all 39 models on the GitHub provider
get a result (not just the first 12); the total time is materially lower than the
sequential sum.

### Finding (corrected) — GitHub 400 "The requested model is not supported": the account is GitHub Education (Student), which only allows Auto model selection
Correction (2026-12-01 20:32): the account is GitHub Pro via Education (Student
Developer Pack), NOT a paid Copilot Pro subscription. GitHub gives Student users Copilot
Pro, but with a hard limit: **Student (and Free) users get models through Auto model
selection only — they cannot request a specific model by name via the API.** Sources:
GitHub Docs "Supported AI models in GitHub Copilot" (per-plan table) and the per-plan
model table (LimitWatch, read 23 Nov 2026).
Evidence that this is Auto-only, not paid-Pro gating: the failing models include
gpt-5.3-codex, gpt-5.6-luna, gpt-6-luna, gemini-3.8-flash and kimi-k3 — all of which a
paid Pro subscription CAN use directly. If the account were paid Pro, those would have
worked. Instead every named model failed and only copilot-search-a/b (the search
models, not gated by the picker) passed. Live proof: real chat to
github/gpt-5.3-codex → 502 (attempt 400); real chat to github/copilot-search-a → 200.
So the GitHub provider in the router is effectively unusable for named models with this
Student account: the router always sends an explicit model name, and Copilot rejects
every explicit model for a Student account with 400 "The requested model is not
supported". (Separately, the most powerful models — gpt-5.6-sol, gpt-6-astra, gpt-6-sol,
gemini-4-argon, claude-opus/fable — need Pro+ / Max / Business / Enterprise even on a
paid plan.)
What would make GitHub models work: a paid Copilot Pro subscription ($10/mo) unlocks
the 17 Pro models (gpt-5.3-codex, gpt-5.6-luna, gpt-6-luna, gemini-3.8-flash, kimi-k3,
claude-haiku/sonnet, etc.); the Pro+ models still need Pro+ ($39/mo). There is no way
to use named GitHub models with a Student account through this router.
Fix (code): (a) classify this error distinctly — in src/admin/providerTest.ts
classifyError, map the message "The requested model is not supported" (and "not
accessible via the /chat/completions endpoint") to a distinct classification
(e.g. model_not_supported) instead of the generic other_error, so the badge reads
"model not supported" and the admin can tell it apart from a broken provider; (b)
after a test run, offer (do not auto-apply) to disable the models that are not
supported for this account, so the list stops advertising models that can never answer.
Do NOT change the adapter's /chat/completions → /responses fallback (it is correct)
and do NOT change the GitHub auth/token flow.

### Feature 1 — Disable failed models after Test All
User request (2026-12-01 20:36): after running "Test Models" on a provider, add a way to
disable the models that failed the test, in one action.
Spec: after a bulk Test Models run finishes, if at least 1 model failed, show a
"Disable failed models (N)" button next to the Test Models button (N = the number of
models that qualify below). Clicking it opens a confirmation listing exactly which
models will be disabled (model id + its error/classification) and asks to confirm;
on confirm, disable only those models and reload the list, then notify
"Disabled N model(s)".
Which failures qualify: a model qualifies when its test result is success=false AND
its failure is non-transient — classification in {model_not_found,
model_not_supported (the new classification from the Finding above), no_access,
payment_required, other_error} with a 4xx status. Exclude transient failures
(classification timeout, quota_exceeded/429, or any 5xx) — those are NOT disabled;
list them separately in the confirmation as "not disabled (transient — retry the
test)" so the admin knows they were skipped. Do NOT disable models that passed, and
do NOT disable models that were not tested (no result). Do NOT touch other providers.
Implementation: reuse the existing batch-toggle pattern in
web/src/pages/ProviderDetailPage.tsx handleBatchToggleModels (loop POST
/api/admin/models/toggle {provider, model, enabled:false} for each qualifying model,
then loadAll()); add a server-side batch toggle endpoint only if it is cleaner than
the loop. The button is hidden/disabled while a test is running and while the disable
is in progress. After disabling, clear those models' entries from testResults (or mark
them disabled) so the list does not show stale failure badges on disabled rows.
Acceptance: after testing the GitHub provider (39 models, most failing with 400
"not supported"), the button appears with the count of non-transient failures;
confirming disables exactly those models (their toggles turn off, they leave the
enabled list) and leaves the passing models (copilot-search-a/b) and the transiently
failed ones untouched; the confirmation lists the models and the transient exclusions.

## Round 4 — Settings cleanup + Web Search/Fetch provider pages (2026-12-01 20:42)

### Settings cleanup — items to remove / consolidate
User request (2026-12-01 20:38–20:42): review the Settings page and remove what is
unnecessary. Live inventory (2026-12-01 20:38, read-only): 4 sections — (1) Gateway
Authentication (AUTH_TOKEN); (2) Routing & Optimization Pipeline; (3) Web Search &
RAG (/v1/search); (4) Media & Workers AI Endpoints. Note: the live page already moved
search-engine API keys to Providers → Web Search / Web Fetch (the cell copy's
SettingsPage.tsx still has the 9 key fields — the deployed code is newer; verify
against the deployed version, not only the cell copy).

Remove:
- **The whole "Media & Workers AI Endpoints" section.** It is purely informational —
  4 read-only cards (POST /v1/images/generations, /v1/images/edits, /v1/audio/speech,
  /v1/audio/transcriptions) with fixed models and no way to change, disable, or
  configure anything. Settings is for changing things; a read-only endpoint list does
  not belong here. Move it to a docs/endpoints page or delete it. Removing it also
  removes the dead "or OpenAI fallback" claims on TTS/STT — no OpenAI provider exists
  in the Providers list, so that fallback has nothing to fall back to.
- **"Default Output Style"** (Routing section). Current value None (Default). It is
  only used inside the context-compression path (src/index.ts:204 passes it as the
  style to applyContextCompression, and only when compression is on and the request
  has no own output_style). The clients (opencode, bot) set their own style; this
  gateway-level default does nothing visible. Remove the setting (and the
  defaultStyle plumbing if it becomes unused).
- **"Global Quota Sharing"** (Routing section). Current value OFF. It is a
  multi-tenant feature (src/routing/cascade.ts:249 passes it to enforceRateLimit to
  share rate limits across principals). This is a single-user gateway with one active
  key; removing it is behavior-preserving (same as OFF). Remove the setting.
- **One of the two "Lock Session" buttons.** The same button appears twice — top-right
  of the page header and bottom-left of the sidebar. Keep one (the header one).

Consolidate (one control, not two):
- **Jina Reader.** It appears in three places: the "Jina Reader (/v1/web/fetch)" toggle
  in Settings, the Jina Reader provider under Providers → Web Fetch, and the Web Search
  section's info line. Keep a single control — the Jina provider's enable switch in
  Providers — and remove the Settings toggle; the POST /v1/web/fetch endpoint
  (src/index.ts:302, currently gated only by the Settings toggle) should respect the
  provider's enabled state instead. Clarify in the UI which control governs the
  endpoint.
- **Provider Circuit Breakers.** The master toggle appears on both Settings and Usage &
  Circuits. Keep it in one place — Usage, where the per-provider breakers live — and
  remove it from Settings (Usage should be the single place to see and toggle
  breakers; Settings should not duplicate it).

Optional (only if never used):
- **MCP Server** (Routing section). Current value OFF. It enables the MCP server
  endpoint (/api/mcp/*, src/index.ts:111). The admin does not use MCP through this
  gateway (opencode has its own MCP). Remove it only if the admin confirms MCP via the
  gateway will never be used; otherwise keep it off.

Keep (do not remove): Gateway Authentication (AUTH_TOKEN) — security-critical; Default
Routing Strategy — the default when a model/combo has multiple steps; Modality Bridge
and Context Compression — real pipeline features, both ON; Active Search Engine + Test
Search — the search configuration and its test.
Fix (not remove): the Web Search section has an explicit "Save" button but the Routing
section has none (its toggles/dropdowns save on change) — label the Save button with
what it saves, or make saving consistent; the Web Search info line omits DuckDuckGo
(the fallback of the selected "Auto Cascade (Configured -> DuckDuckGo)") and includes
Jina Reader, which is a fetch tool, not a search engine — fix the list; the Test Search
query and results persist across reloads — clear them on load or add a Clear button;
the Gateway Authentication text exposes the internal KV namespace name ("KV OMNI_KEYS")
— reword it.
Acceptance: the Settings page has no read-only informational section, no setting that
does nothing at its current value, and no control duplicated on another page; every
remaining toggle/dropdown has a visible effect.

### Web Search / Web Fetch provider pages are sparse — combine the Settings search config with 9Router's Web Search Config
Observation (2026-12-01 20:40, screenshots): the Tavily provider page shows only a
Connections card (1 connection, Active) and the rest of the page is empty — no Endpoint
section, no model/pricing info, no usage, no example. The same applies to Jina Reader
(Web Fetch). Compare with a chat provider page (Connections + Endpoint + Available
Models). The actual search configuration lives separately in Settings → Web Search &
RAG (Active Search Engine dropdown + Test Search), disconnected from the provider
pages.
Reference — 9Router's "Web Search Config" (the admin's 9Router instance): a dedicated
config that shows Mode (chat-completions), Model (gemini-2.5-flash), Pricing (link),
Free tier (15 RPM, 1M tokens/day), plus a working "Example" (endpoint, API key, query,
type, max results, country, language, a runnable curl REQUEST and a sample RESPONSE).
Proposal (user's idea): combine the two — enrich the Web Search / Web Fetch provider
pages (or the Settings Web Search section) into one unified search configuration that,
for the active search engine, shows: the engine + mode + model, pricing and free-tier
limits, the provider's connections/keys, a runnable example (endpoint + curl + sample
response) like 9Router's, and the existing Test Search. The goal is that a search/fetch
provider page is no longer mostly empty and the admin can see and test the search
config in one place, instead of the config living in Settings while the provider page
is blank.
Acceptance: opening a Web Search provider (Tavily) shows the search config
(engine/mode/model/pricing/free-tier), its connections, and a working example/test; the
same for a Web Fetch provider (Jina Reader); the Settings Web Search section and the
provider page agree on which engine is active (single source of truth) and do not
duplicate or contradict each other.

### Feature 2 — CLI Tools Configure: pick an existing API key, and make the model list follow the key's restrictions
User request (2026-12-01 20:49, screenshots): in the CLI Tools Configure dialogs
(OpenCode, Claude Code, DeepSeek), the "API Key / Token" field should let the admin pick
one of the already-configured keys instead of showing the
`<YOUR_AUTH_TOKEN_OR_VIRTUAL_KEY>` placeholder, and the Model/Combo picker below it
should follow that key: if the key has restricted models, those models go into the
picker; if the key is unrestricted, the admin chooses freely.
Current behavior (web/src/pages/CliToolsPage.tsx): the key field is a free-text `<input>`
with a `<datalist>` (~line 356-370) — it does offer the virtual keys as suggestions, but
it is a text field, not a picker (awkward on mobile, easy to leave the placeholder in),
and the model dropdown (`modelOptions`, ~line 266-283) is built from combos + the first 8
models per connected provider, independent of the selected key — it ignores the key's
restrictions entirely. (Related: Bug 11 — the model list mixes id formats and only lists
~37 of 531 enabled models.)
Data available: the page already loads `/api/admin/virtual-keys` into `virtualKeys`; each
`VirtualKeyItem` (web/src/lib/api.ts:107) carries `restricted?: boolean` and
`allowedModels: string[]`. The server (src/admin/routes.ts:1074) returns `id`/`key` as the
actual key value, `keyPreview` masked, `restricted`, and `allowedModels`. The restriction
logic already exists in the Endpoint page (`isKeyRestricted`, EndpointPage.tsx:38).
Fix:
- Replace the free-text key input + datalist with a proper dropdown/select listing the
  configured virtual keys (label: name + masked preview, value: the key), plus a "custom /
  master token" option that keeps the `<YOUR_AUTH_TOKEN_OR_VIRTUAL_KEY>` placeholder for
  manual entry. Selecting a key puts that key's value into the generated snippet.
- Make the Model/Combo picker depend on the selected key: if the selected key is
  restricted (`restricted === true` and `allowedModels` is non-empty), the picker lists
  that key's allowed models (including wildcard entries such as `omni-best-tools/*` as-is;
  do not try to expand them); if the key is unrestricted, the picker offers the full
  choice (all enabled combos + all enabled models — see Bug 11 for the canonical-id and
  completeness fixes). When the key changes, reset the selected model to a valid option
  for that key (first allowed model, or the previous selection if it is still allowed).
- The generated snippet uses the selected key and the selected model (unchanged).
- This applies to the shared Configure dialog, so it lands for all CLI tools; the admin
  specifically called out OpenCode, Claude Code, and DeepSeek.
Acceptance: opening OpenCode (or Claude Code / DeepSeek) Configure shows a key dropdown
with the configured keys by name; picking the restricted "test" key (26 allowed models)
makes the model picker list only those models; picking the unrestricted "Opencode" key
makes the model picker offer the full list; the copied snippet contains the picked key
and a model that key allows.

## Round 5 — CLI Tools: keep 4 tools; connection-row alignment; Proxy Pools layout (2026-12-01 20:53)

### Feature 3 — CLI Tools: keep only OpenCode, Claude Code, DeepSeek TUI, and OpenAI Codex CLI
User request (2026-12-01 20:53, updated 20:55 to also keep Codex): keep 4 CLI tools —
OpenCode, Claude Code, DeepSeek, and OpenAI Codex CLI (the three the admin named on
2026-12-01 20:49, plus Codex added 20:55). Remove the other 8 from the CLI_TOOLS array
in web/src/pages/CliToolsPage.tsx: Cline (cline), Kilo Code (kilo), Roo Code (roo),
Continue (continue), Cursor (cursor), Amp CLI (amp), Qwen Code (qwen), VS Code Token
Alias (copilot). Keep: Claude Code (claude), OpenCode (opencode), DeepSeek TUI
(deepseek-tui), OpenAI Codex CLI (codex). This removes the tool cards from the CLI Tools
page only; it does not remove the underlying protocols/endpoints.
Acceptance: the CLI Tools page shows exactly 4 cards (OpenCode, Claude Code, DeepSeek
TUI, OpenAI Codex CLI); the Configure dialog still works for all four (with Feature 2's
key picker + key-aware model list).

### Bug 14 — Connection row controls misaligned relative to the key (mobile)
Symptom: on a provider detail page (e.g. Tavily, screenshot 2026-12-01 20:40), the
connection row's controls — the enable/disable Toggle, the edit (pencil) button, and
the delete (trash) button — sit on a separate row below the key, right-aligned, instead
of on the same row as the key (name + masked preview). They look disconnected from the
key they control.
Root cause: web/src/pages/ProviderDetailPage.tsx, the credential row (~line 733-740)
uses `flex flex-col sm:flex-row` — on mobile it stacks vertically, and the controls
container has `self-end sm:self-center`, so on a phone the controls drop to a second
line aligned to the right. (The same pattern is used for the Antigravity account rows,
~line 700.)
Fix: keep the controls on the same row as the key on all screen sizes (e.g. `flex-row
items-center` with the key info truncating), vertically centered with the key
name/preview; do not let them wrap to a separate line below the key. Apply the same
fix to the Antigravity account rows.
Acceptance: on a phone-width viewport, a connection row shows the key (name + masked
key) and the Toggle/edit/delete on one horizontal line, the controls vertically centered
with the key; nothing wraps below the key.

### Layout review — Proxy Pools page arrangement
User note (2026-12-01 20:53): the layout/arrangement is not reasonable. Observations
from the screenshots: the page reads as a jumble — the action row (Deploy Relay /
Batch Import / Add Proxy Pool), then a relay-URL config card, then the stats/filter
row, then the pool list/empty state — with the open Deploy Relay menu overlapping the
relay-URL card below it (see Bug 9).
Fix: review and rationalize the Proxy Pools page layout — put the sections in a clear
logical order with proper spacing, visually separate the relay-URL config from the pool
list, and ensure dropdown menus are contained (see Bug 9) and never overlap the content
below. Apply the same alignment care to the provider detail connection rows (see
Bug 14).
Acceptance: the Proxy Pools page has a clear top-to-bottom order with no section
overlapping another; opening the Deploy Relay menu does not cover or shift the content
below; the relay-URL config is visually separated from the pool list.

### Minor 7 — Add Proxy Pool dialog uses "Residential VPS" in placeholders/examples instead of generic text
User report (2026-12-01 21:12, screenshot): in the Add Proxy Pool dialog, the
placeholder/example text uses the specific label "Residential VPS" — the Pool name
field's placeholder, the Label (optional) field's placeholder, and the Batch import
example lines ("socks5h://user:password@host:1080, Residential VPS"). The dialog should
use generic placeholder/example text instead (e.g. "My pool" / "Pool name" for the name
field, "Label" for the label field, and a generic label in the batch-import example), so
the admin is not nudged toward a specific naming scheme.
Fix: replace the "Residential VPS" placeholder/example text in the Add Proxy Pool dialog
(Pool name placeholder, Label placeholder, Batch import example lines) with generic
placeholder text. Keep the URL format examples (socks5h://user:password@host:1080,
http://user:password@host:8080) as-is — only the label part should be generic.
Acceptance: opening Add Proxy Pool shows generic placeholder text in the Pool name and
Label fields and in the Batch import example; "Residential VPS" no longer appears as a
placeholder or example.

## Round 6 — Hardcoded version (found during deploy verification, 2026-12-01 21:01)

### Bug 15 — /health reports a hardcoded version/commit that never changes with deploys
Symptom: GET /health returns `version: "2.0.0"` and `commit: "er-2.0.0"` even after a new
commit is deployed (verified 2026-12-01 20:59: after commit 5c375d5 was deployed and its
fixes were confirmed live via the API, /health still reported 2.0.0/er-2.0.0). The same
hardcoded values are sent as `X-EdgeRouter-Version` / `X-EdgeRouter-Commit` response
headers. There is no way to tell from /health (or the headers) which commit is actually
deployed.
Root cause: src/config/version.ts defines `APP_VERSION` and `APP_COMMIT_SHA` as hardcoded
string constants (cell copy: "1.0.0" / "er-1.0.0"; deployed: "2.0.0" / "er-2.0.0"). They
only change when someone manually edits version.ts — they are not the deployed git
commit. src/index.ts:140 (/health) and src/index.ts:135-136 (response headers) return
these constants verbatim.
Fix: make /health (and the X-EdgeRouter-* headers) report the actual deployed git commit
SHA — inject it at build/deploy time (e.g. a build script that writes the current git SHA
into version.ts, or a wrangler `vars`/`define` value set by the deploy pipeline), and keep
the human version ("2.0.0") as a separate field. The commit field must change on every
deploy; a manual bump is not acceptable.
Acceptance: after a deploy of a new commit, GET /health returns the new commit's SHA (or
a value that changes with it); the previous commit's SHA is no longer reported.

## Rules

- Work only in this repo (/home/admin/gateways/edge-router). Do not deploy, push, or
  commit.
- Typecheck, tests, and build must pass. Add or update tests for Bug 1 (listing ids ==
  chat-accepted ids), Bug 2 (unknown custom-provider sub-model → 400, single attempt),
  and Bug 6 (/cli alias). Run the existing test suite; do not break
  cascade-error-scope tests.
- Do not change any stored credential, key, or provider config. Do not rotate or
  re-enable anything. These are code fixes, not config changes.
- Do not include any secret/token/key value in code, tests, or commit messages. The QA
  used the box-stored virtual key and the user's own master-token login; neither value
  is in this brief.
