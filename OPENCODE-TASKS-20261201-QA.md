# OPENCODE-TASKS-20261201-QA — EdgeRouter bug fixes from 2026-12-01 QA

Context: QA pass on https://api.caelestia.ccwu.cc/ (router v2.0.0, commit er-2.0.0) on
2026-12-01, using the "Opencode" virtual key for the API and the master token for the
dashboard (read-only). Evidence: curl tests from the box + a browser walkthrough of every
dashboard section. All 6 bugs below are reproduced with concrete inputs/outputs. Fix all
of them in this repo (/home/admin/gateways/edge-router). Do NOT deploy, push, or commit.
Typecheck + tests must pass.

## Bug 1 — GET /v1/models lists custom-provider models WITHOUT the provider prefix, but chat requires the prefixed id

Symptom: GET /v1/models returns 535 models, 0 with river/, coa/, antigravity/ prefixes.
The 9 River models are listed bare (deepseek-ai/DeepSeek-V4.1-Flash-1017, GLM-5.3,
Qwen/Qwen3.5-9B, ...), coa as bare deepseek-v4-1-flash-1017, Antigravity as bare
gemini-3-8-flash / gemini-4-argon / gemini-4-carbon. But POST /v1/chat/completions with
the bare id from the list returns 400 {type: invalid_request_error, code:
model_not_found} ("Model 'deepseek-ai/DeepSeek-V4.1-Flash-1017' is unknown..."), while the
prefixed id river/deepseek-ai/DeepSeek-V4.1-Flash-1017 returns 200 with a real answer.
So the discovery endpoint hands clients ids the chat endpoint rejects. This also breaks
the Messenger bot's `.model` command (it validates against /v1/models, so
`.model river/...` is rejected because the prefixed id is absent from the list).

Root cause: src/config/modelRegistry.ts listAllAvailableModels() (line ~830), section 2
(custom providers): entries are pushed with `modelId: mId` (the raw sub-model id as
stored in cp.models, no provider prefix). Built-in providers go through
enrichModelMetadata and come out prefixed. Consumers: src/index.ts GET /v1/models
(line ~152) and src/admin/store.ts:189.

Fix: make listAllAvailableModels() return the canonical prefixed id for custom
providers: modelId = `${cpId}/${mId}` (e.g. river/deepseek-ai/DeepSeek-V4.1-Flash-1017),
the same id /v1/chat/completions accepts. Audit every consumer of
listAllAvailableModels (index.ts, store.ts) and any code that compares model ids
(isModelAllowed / isRequestModelAllowed / virtual-key allowedModels matching) so the
prefixed form is used consistently; do not break the existing prefixed ids for
built-ins.

Acceptance: GET /v1/models (with the Opencode key) lists
river/deepseek-ai/DeepSeek-V4.1-Flash-1017, coa/deepseek-v4-1-flash-1017,
antigravity/gemini-3.8-flash-low (or the provider's actual ids) with their prefixes;
every id returned by /v1/models is accepted by POST /v1/chat/completions (no 400
model_not_found for a listed id). Add a test that asserts the listing ids are exactly
the ids the chat resolver accepts.

## Bug 2 — Unknown model for a known custom provider returns 502 cascade_exhausted (with wasted retries) instead of 400 model_not_found

Symptom: POST /v1/chat/completions {model: "river/no-such-model-xyz"} returns 502
{type: cascade_exhausted, message: "All providers failed..."} with attempts
[{provider: river, model: river/no-such-model-xyz, status: 404}, {same, status: 404}]
— the router retried a 404 twice. A bare unknown id
(deepseek-ai/DeepSeek-V4.1-Flash-1017, not in the registry) correctly returns 400
model_not_found. So the same class of error gets two different statuses depending on
whether the id has a provider prefix.

Root cause: src/routing/cascade.ts resolveCandidates() (line ~34), step 3:
`const isCustomGenericProvider = Boolean(adminCfg?.customProviders?.[providerId]) &&
!PROVIDER_REGISTRY[providerId];` then `const subModelInCatalog = isCustomGenericProvider
|| provAllModels.includes(subModel) || ...` — for ANY custom provider the membership
check is short-circuited to true, so an unregistered sub-model still yields a candidate
and enters the cascade, where the provider 404s and the retry loop (maxRetries) retries
it.

Fix: (a) remove the isCustomGenericProvider bypass — validate the sub-model against the
provider's registered model list (PROVIDER_REGISTRY / getStaticCatalog /
adminCfg.customModels / adminCfg.customProviders[providerId].models) the same way
built-ins are validated, so an unregistered sub-model yields 0 candidates and the
existing 400 model_not_found path runs; (b) in the cascade retry loop, do not retry when
the provider returns 404 (a 404 means the model does not exist — retrying cannot help);
treat a provider 404 as terminal for that candidate and move on / surface
model_not_found.

Acceptance: POST /v1/chat/completions {model: "river/no-such-model-xyz"} returns 400
model_not_found with exactly 1 attempt recorded (no retry); the same for any
unregistered sub-model of a custom provider. Existing valid models still route. Add a
test for an unknown custom-provider sub-model (asserts 400, not 502, and a single
attempt).

## Bug 3 — Antigravity provider is shown as healthy while both OAuth accounts are disabled (dead provider, no warning)

Symptom: In the dashboard, Providers → Antigravity shows the provider switch Enabled
and all 39 models enabled, but BOTH OAuth connections are Disabled (#1
bricklinux689@gmail.com, #2 archlinus9999@gmail.com). No error/invalid banner and no
warning that the provider has zero usable credentials. The API side agrees the provider
is dead: chat to antigravity/gemini-3.8-flash-low returns 502 cascade_exhausted with
attempt status 0.

Root cause: the provider detail page (web/src/pages/ProviderDetailPage.tsx) and the
providers list (web/src/pages/ProvidersPage.tsx) render provider.enabled and model
states but never compute "has any usable credential" (a credential with enabled !==
false). The admin config endpoint (src/admin/routes.ts GET /config) already returns each
credential's enabled flag — the UI just doesn't aggregate it.

Fix: compute hasUsableCredential per provider (any stored credential/OAuth connection
with enabled !== false). When a provider is enabled but has zero usable credentials:
(a) show a prominent warning banner on its provider detail page ("No usable credentials
— this provider cannot serve requests"); (b) show a warning badge on the providers list
row; (c) do not advertise its models as routable in GET /v1/models (or, at minimum,
mark them — prefer excluding them from the listing while the provider has no usable
credential, and restore them when a credential is re-enabled). Keep the change to
display/listing; do not auto-disable the provider or its models in stored config.

Acceptance: with both Antigravity OAuth accounts disabled, the Antigravity detail page
shows the no-credential warning, the providers list shows a warning badge, and GET
/v1/models does not list antigravity/* models (or marks them unavailable). Re-enabling
one credential clears the warning and restores the models.

## Bug 4 — Combos route first to providers with no usable credentials (dead first steps)

Symptom: Combos & Routing shows 4 combos, all Active. omni-free and omni-best-tools
start with antigravity/gemini-4-hydrogen-high/medium (Antigravity is dead, Bug 3). All
combos lean on gemini/gemini-3.8-flash and gemini/gemini-3.8-pro (Gemini provider
Disabled, no connections), groq/llama-3.1-8b-instant and groq/qwen-2.5-coder-32b (Groq:
no connections), alibaba/qwen-max (Alibaba: no connections), and openai/gpt-4o-mini (no
OpenAI provider exists in the Providers list at all). The top steps of
omni-free/omni-best-tools will always fail over.

Root cause: combo targets are stored in adminCfg.combos and rendered by
web/src/pages/CombosPage.tsx with no validation against provider credential state.
resolveCandidates (cascade.ts) does filter combo targets via isCandidateAllowed, but
that checks provider/model enablement, not whether the provider has a usable credential
— so dead first steps still enter the cascade and fail at call time.

Fix: (a) display-time: on the Combos page, check each target's provider for a usable
credential (reuse the helper from Bug 3) and flag any step whose provider has none
(warning icon + text, e.g. "provider has no usable credential — this step will fail");
(b) save-time: when a combo is created/edited, warn (do not block) if a step references
a provider with no usable credential or a model that is not in that provider's list;
(c) routing: in resolveCandidates combo handling, skip (don't just fail over from)
targets whose provider has no usable credential, so a dead first step doesn't burn a
cascade attempt — or, at minimum, ensure the first live target is tried first. Prefer
(a)+(b) and implement (c) only if it doesn't change combo ordering semantics.

Acceptance: the Combos page flags the dead steps (antigravity/gemini-4-hydrogen-*,
gemini/*, groq/*, alibaba/qwen-max, openai/gpt-4o-mini) with a visible warning; saving
a combo with such a step shows a warning; a chat to omni-free reaches a live model
without first burning attempts on the dead Antigravity step.

## Bug 5 — A virtual key allows a model id that does not exist (stale allowed-model entry)

Symptom: the "test" virtual key (Restricted, 26 models) allows
antigravity/gemini-3.8-flash, but Antigravity's model list contains no bare
gemini-3.8-flash — only gemini-3.8-flash-high/medium/low/tiered. The allowed-model
entry references a non-existent model id.

Root cause: virtual-key allowedModels are stored in adminCfg.virtualKeys and
rendered/edited via web/src/components/endpoint/KeyAccessControls.tsx and
web/src/pages/EndpointPage.tsx with no validation against the known canonical model
ids.

Fix: validate each allowed-model entry against the known canonical model ids (from
listAllAvailableModels, after Bug 1's fix, plus combo ids). When displaying a key, flag
any entry that matches no known model with a visible "unknown model" marker. When saving
a key, warn about unknown entries (do not silently drop them — the admin may be adding
a model that isn't registered yet — but make the warning explicit). Add the same
validation to the admin API that saves virtual keys (src/admin/routes.ts) so a stale
entry is at least logged/flagged server-side.

Acceptance: the "test" key's antigravity/gemini-3.8-flash entry is shown flagged as
unknown; saving a key with an unknown model id shows a warning. No existing key is
modified by the fix itself.

## Bug 6 — Navigating to /cli silently renders the home page instead of CLI Tools (or a 404)

Symptom: opening https://api.caelestia.ccwu.cc/cli renders the Endpoint & Key home page
with no error. The correct route is /cli-tools.

Root cause: web/src/App.tsx routeFromPath(): VALID_PAGES = ["endpoint", "providers",
"combos", "usage", "quota", "cli-tools", "settings"] — "cli" is not in the list, so it
falls through to { page: "endpoint" }.

Fix: add "cli" as an alias for "cli-tools" in routeFromPath (so /cli renders CLI
Tools), and update any sidebar/link that points to /cli to use /cli-tools. (Do not
change the canonical route; /cli-tools stays the canonical path.)

Acceptance: opening /cli shows the CLI Tools page (same as /cli-tools); unknown paths
still fall back to home (existing behavior preserved).

## Minor 1 — CoArena Key #2 is Disabled with no explanation

Symptom: Providers → CoArena (coa) shows Key #1 Active and Key #2 Disabled (switch off,
"brick" icon), with no error/invalid message explaining why it is disabled.

Fix: on the provider detail page, surface the disable reason for a credential when one
is stored; if no reason is stored, show the last provider-test error for that
credential (from providerTest / the last test run), or at minimum a "Disabled —
re-enable to test" hint. If the backend does not store a reason, add one (record the
reason/timestamp when a credential is disabled or fails validation).

Acceptance: Key #2 shows a reason or the last test error next to its Disabled state.

## Minor 2 — Usage claims "Healthy Circuits 21/21" while circuit breakers are disabled

Symptom: Usage & Circuits shows "Healthy Circuits 21/21" in the header, but the
circuit-breaker master switch is off and all 21 provider breakers show 0 failures /
Disabled (consistent with Settings, where Provider Circuit Breakers is off).

Fix: in web/src/pages/UsagePage.tsx, when the circuit-breaker master switch is off,
show "Disabled" (or "Circuit breakers off") instead of "Healthy Circuits N/N". Only
claim healthy when breakers are actually enabled and no circuit is open.

Acceptance: with breakers off, the Usage header does not claim healthy circuits; with
breakers on and no open circuits, it shows the healthy count as before.

## Also fix (UI consistency, same root cause as Bug 1)

Virtual-key allowed-model chips (web/src/pages/EndpointPage.tsx,
web/src/components/endpoint/KeyAccessControls.tsx) display model ids with the provider
prefix stripped (e.g. "deepseek-ai/DeepSeek-V4.1-Flash-1017" for
river/deepseek-ai/DeepSeek-V4.1-Flash-1017, "gemini-3.8-flash" for
antigravity/gemini-3.8-flash), with the full id only in a description attribute. Show
the full canonical prefixed id on the chip. (This is the UI face of Bug 1; fix it
together with Bug 1 so the API listing, the provider pages, the combo pages, and the
key chips all use the same canonical ids.)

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
