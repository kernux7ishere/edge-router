# OPENCODE-TASKS-20261201-QA2 — EdgeRouter new bugs (follow-up to the 2026-12-01 QA)

Context: the 2026-12-01 QA brief (OPENCODE-TASKS-20261201-QA.md) was deleted after
commit 97b13ee fixed all its items. This is a NEW brief for bugs found after that fix.
Fix the items below in this repo (/home/admin/gateways/edge-router). Do NOT deploy, push,
or commit. Typecheck + tests must pass.

## Bug 17 — "Disable failed models" does not disable the failed models (Nvidia NIM)

User report (2026-12-01 21:46, screen recording of the Nvidia NIM provider detail
page): after running "Test Models", 18 models failed with "404 model_not_found" (plus
1 passed, 1 with a 422, the rest untested). The user clicked "Disable failed models
(18)", confirmed in the modal, and the page reloaded — but ALL the failed models are
STILL enabled (orange toggles). The test-result badges were cleared and the "Disable
failed models" button disappeared, but the models themselves were not disabled.
Reproducible on the live dashboard.

Root cause: `handleDisableFailedModels` in web/src/pages/ProviderDetailPage.tsx strips
the `provider.id/` prefix from `result.model` before POSTing to
`/api/admin/models/toggle`, but the model list (`m`) and the row's `modelStates`
lookup use the FULL prefixed id. Concretely, for Nvidia NIM the stored model ids are
the full upstream ids (e.g. `nvidia/ai-synthetic-video-detector`), so the row reads
`modelStates["nvidia/nvidia/ai-synthetic-video-detector"]` (via
`${provider.id}/${m}`), while the disable writes to
`modelStates["nvidia/ai-synthetic-video-detector"]` (single prefix) — a different key,
so the toggle never flips. The single-model toggle (`handleToggleModel`) and the batch
toggle (`handleBatchToggleModels`) send `m` as-is (no stripping), so they hit the
right key and work.

Fix: in `handleDisableFailedModels`, send `result.model` as-is to
`/api/admin/models/toggle` (no prefix stripping), matching `handleToggleModel` /
`handleBatchToggleModels`. Do NOT change the server toggle endpoint or the
`modelStates` key scheme in this fix (the double-prefix key is consistent between the
row read and the single/batch toggle; normalizing the id format everywhere is a
separate cleanup). Verify on the live dashboard: run Test Models on Nvidia NIM, click
"Disable failed models", confirm — the failed models' toggles must flip to off (grey)
and stay off after a reload, and the success toast must report the count disabled.

Acceptance: after confirming "Disable failed models" on a provider with failed models,
every qualifying failed model shows as disabled (toggle off) and remains disabled
after reloading the page; the button/toast count matches the number actually disabled.

## Bug 18 — Modal traffic-light dots look outdated; use a clean X close button

User report (2026-12-01 21:53, two screenshots of the "Disable models that failed the
test" modal): the modal's header shows three macOS-style traffic-light dots (1 red
close dot + 2 grey decorative dots) on a wide viewport, which looks like an outdated
OS window. The user wants the modal to look like the clean version in the second
screenshot: just the title and a single X close button in the top-right, on all
screen sizes.

Root cause: web/src/components/ui/Modal.tsx renders the traffic lights when
`showTrafficLights` is true (the default), inside a `hidden lg:flex` container — so
on a viewport >= lg (e.g. a desktop-mode phone browser) the modal shows the 3 dots
(red `#FF5F56` + two grey `bg-[#3a3a3a]/20` / `dark:bg-white/15` circles), while on
narrower screens it shows only the mobile X (`lg:hidden`). The `showTrafficLights`
prop is not passed by any caller (only defined in Modal.tsx), so removing it is safe.

Fix: remove the traffic-light dots and the `showTrafficLights` prop from Modal.tsx;
always render a single X close button in the header's top-right on ALL breakpoints
(the existing `close` material icon button, currently `lg:hidden` — drop the
`lg:hidden` so it shows everywhere). Keep Escape-to-close and overlay-click-to-close.
ConfirmModal uses Modal and inherits the change.

**Apply the same removal EVERYWHERE the macOS traffic-light dots appear — search the
whole web/ tree and remove them all, do not stop at the modal.** The same 3-dot row
(red `#FF5F56` / yellow `#FFBD2E` / green `#27C93F`) also appears as a purely
decorative row in:
- web/src/components/layout/Sidebar.tsx (comment `{/* macOS Traffic Lights */}`, the
  3 dots at the top of the sidebar) — remove the row entirely.
- web/src/components/layout/AuthGate.tsx (the 3 dots at the top of the login card) —
  remove the row entirely. Per the user (2026-12-01 22:04): for the login page, just
  removing the 3 dots is enough — no replacement element, no redesign of the card.
- The "Add Proxy Pool" / "Edit Proxy Pool" modal (ProxyPoolsPage.tsx) uses the shared
  Modal, so it is fixed by the Modal.tsx change — verify it shows the clean X and no
  dots after the fix.
Grep for `FF5F56`, `FFBD2E`, `27C93F`, `Traffic Lights`, `showTrafficLights` across
web/src and remove every remaining traffic-light row; no new decorative dots anywhere.

Acceptance: every modal in the dashboard shows a single X close button in the
top-right on desktop and mobile, with no traffic-light dots on any viewport; the
sidebar and the login card have no traffic-light dot row either.

## Bug 19 — Deploy Relay menu still overflows off-screen left on mobile (Bug 9 regression)

User report (2026-12-01 21:57, two screenshots of Proxy Pools): on mobile, tapping
"Deploy Relay" opens the menu shifted left and cut off by the screen edge (menu
items' left text is clipped: "…cker VPS", "…TP and SOCKS5…", "…orker", "…ent guide").
The 97b13ee fix changed the menu to `absolute right-0` (right-aligned under the
button), which works on desktop where the button sits at the right end of the action
row, but on mobile the button wraps to the LEFT edge of the screen, so a right-aligned
20rem-wide menu extends left past the viewport edge. Image 2 (desktop/wide) looks
fine; image 1 (mobile) is broken.

Root cause: web/src/pages/ProxyPoolsPage.tsx:250 — the menu is `absolute right-0 ...
w-[min(20rem,calc(100vw-2rem))]`. On mobile the trigger button is near the left edge
(its right edge is only ~170px from the left), so a right-aligned 320px menu runs
from ~-150px to ~170px, overflowing off-screen left. The `right-0` fix only handled
the desktop case (button at the right edge).

Fix: make the menu alignment responsive — left-aligned to the button on mobile,
right-aligned on desktop. Use `left-0 md:left-auto md:right-0` (drop the bare
`right-0`). The menu's left edge then lines up with the button's left edge on mobile
(the user's requested alignment), keeping it on-screen, while desktop keeps the
current right-aligned behavior. Keep the existing Escape/outside-click close behavior
and the `w-[min(20rem,calc(100vw-2rem))]` width cap.

Acceptance: on a ~390px mobile viewport, tapping Deploy Relay opens the menu fully
on-screen with its left edge aligned to the button's left edge and no text clipped;
on desktop the menu still opens right-aligned under the button with no overflow.

## Bug 20 — Proxy Relay "Save" button is vertically misaligned with the Relay URL input

User report (2026-12-01 22:08, light-theme screenshot of Proxy Pools): the orange
"Save" button in the Proxy Relay card sits noticeably lower than the Relay URL input
field — it looks detached, level with the hint text instead of with the input box.

Root cause: web/src/pages/ProxyPoolsPage.tsx (Proxy Relay card) — the row is
`flex flex-col md:flex-row gap-3 items-end`. The Input renders a label + the input
box + a 2-line hint, so the whole Input block is ~106px tall, while the Save button
is ~40px. With `items-end` the button aligns to the BOTTOM of the row (the bottom of
the hint text), so on the row layout it sits ~39px below the input field's center
instead of next to the input box.

Fix: align the Save button with the input FIELD, not with the bottom of the hint.
Preferred: move the hint out of the flex row — render it as a separate paragraph
below the row (next to the existing "No proxy pools are used by default" note) — so
the row holds only the input field and the button, and `items-end` lines the button
up with the input field's bottom edge. (Changing `items-end` to `items-center` alone
only reduces the offset to ~6px, it does not align them exactly.) Check the same
pattern anywhere else an Input with a hint sits in a flex row with a button.

Acceptance: on desktop and mobile, the Proxy Relay Save button's vertical position
lines up with the Relay URL input box (same top/bottom as the text field), not with
the hint text below it.

## Bug 21 — Deploy Relay dropdown overlaps/covers the Proxy Relay (Relay URL) card

User report (2026-12-01 22:10, light-theme screenshot of Proxy Pools): when the
Deploy Relay menu is open, it overlaps the Proxy Relay card below it — the card's
title/subtitle ("Proxy Relay" / "Relay URL for all providers…") are hidden behind the
open menu, and the menu sits directly on top of the Relay URL input area, so the two
layers read as one jumbled block instead of a menu floating above the card.

Root cause: the Deploy Relay menu is an `absolute top-full z-20` dropdown inside a
`relative isolate` wrapper (ProxyPoolsPage.tsx:233, 250), and the Proxy Relay Card
starts immediately below the action row, so the open menu covers the card's header.
The Card itself is static (no positioning/z-index), so the menu does paint on top —
the problem is the overlap itself, not the stacking order. Combined with the Bug 19
left-overflow, the overlap looks broken on mobile.

Fix: ensure the open Deploy Relay menu does not obscure the Proxy Relay card's
content. As part of the Bug 19 repositioning, verify the menu opens fully on-screen
and does not cover the Relay URL input or the card's title/subtitle; the menu must
read as a distinct floating layer (opaque background, border, shadow) with a clear
gap from the card below. If the menu cannot avoid covering the card header at this
spot, open it upward or add enough spacing so the card header stays visible.

Acceptance: with the Deploy Relay menu open on mobile (~390px) and desktop, the
Proxy Relay card's title/subtitle and the Relay URL input remain visible and are not
covered by the menu; the menu itself is fully on-screen with no clipped text.

## Bug 22 — Mobile sidebar drawer stays open and covers the main content, cutting off endpoint URLs and key names

User report (2026-12-01 22:12, screenshot of Endpoint & Key with the sidebar drawer
open): the sidebar drawer covers the left part of the main content, so the endpoint
URLs are clipped on the left (only "…ccwu.cc/v1", "…ccwu.cc/v1/chat/completions", … are
visible) and the API key rows are cut off on the left (only a "]" shows at the
sidebar's edge) — the URLs and key names are unreadable while the drawer is open.

Root cause (to verify in the deployed build): the mobile drawer is a fixed overlay
(`fixed inset-y-0 left-0 z-50`, DashboardLayout.tsx) with a backdrop (`z-40
bg-black/25`, closes on tap). Sidebar.tsx `handleSelect` calls `onNavigate` then
`onClose`, and DashboardLayout passes `onClose={() => setSidebarOpen(false)}` to the
mobile Sidebar — so tapping a nav item SHOULD close the drawer. But in the user's
screenshot the drawer is still open on the Endpoint & Key page (the item they just
navigated to), with the content obscured behind it. Either the close-on-navigate is
not firing in the deployed build, or the drawer was re-opened and the content behind
it is unreadable while it is open.

Fix: verify the drawer actually closes when a nav item is tapped on mobile (and when
the backdrop is tapped); if it does not, fix the close path. While the drawer is
open, the content behind it must not be left half-readable — the backdrop should dim
it clearly enough that the drawer reads as a separate layer, and closing the drawer
must restore the full content (endpoint URLs and key names fully visible, not clipped
on the left).

Acceptance: on mobile, tapping a nav item in the sidebar navigates AND closes the
drawer, leaving the Endpoint & Key content fully visible; tapping the backdrop also
closes it. Endpoint URLs and key names are never clipped on the left by the drawer.

## Feature 4 — Search & Fetch providers: drop the separate category sections, use role badges instead (Firecrawl does both)

User request (2026-12-01 22:15, Providers page screenshot, "Search & Fetch" filter):
do not split web search and web fetch providers into two separate category sections
("Web Search Providers" / "Web Fetch Providers"). Show them in ONE group and mark
each provider's role with a badge. Reason: Firecrawl does BOTH web search and web
fetch, so forcing it into only the "Search" section is wrong — it must carry both a
Search badge and a Fetch badge.

Current behavior (verified at 97b13ee): ProvidersPage.tsx `getProviderCategory`
returns a SINGLE category per provider ("search" OR "fetch", from
`ProviderItem.category`), and `sections` renders two separate sections (sectionSearch
"Web Search Providers", sectionFetch "Web Fetch Providers"). The badge is also
either/or — `cat === "search"` shows the Search badge, `cat === "fetch"` shows the
Fetch badge — so a provider can never show both. Firecrawl's category is "search",
so it appears only under Web Search Providers with only a Search badge, even though
it also serves web fetch.

Fix:
- Merge the search and fetch providers into ONE section on the Providers page (a
  single "Search & Fetch" group — no separate "Web Search Providers" / "Web Fetch
  Providers" headings). Keep the "Search & Fetch" filter tab as-is (it already
  matches both categories).
- Let a provider carry MULTIPLE roles, not a single category. Firecrawl must carry
  both "search" and "fetch". The registry (`src/config/searchProviders.ts`) defines
  `SearchProviderCategory = "search" | "fetch"` (single) and `SEARCH_PROVIDERS`
  has firecrawl with `category: "search"` only — change it to a roles array (e.g.
  `roles: ("search" | "fetch")[]`) so Firecrawl is `["search", "fetch"]`.
- Render one badge per role the provider has: Firecrawl shows BOTH a Search badge
  and a Fetch badge; Tavily, Exa, Serper show Search; Jina Reader shows Fetch. One
  card per provider — do not list a provider twice, put all its role badges on the
  one card.
- **Backend fetch fallback (the other half of multi-role):** POST /v1/web/fetch
  (src/index.ts) is currently hardcoded to Jina Reader only (`fetchWithJinaReader`);
  there is NO Firecrawl scrape anywhere in the codebase and `FETCH_PROVIDER_ORDER`
  is `["jina-reader"]` only. Add a Firecrawl scrape driver (POST
  https://api.firecrawl.dev/v1/scrape, returns Markdown like Jina) and wire it into
  /v1/web/fetch as fallback with priority jina-reader (free/fast default) →
  firecrawl (fallback when Jina is blocked, returns an error, or the page renders
  heavy JS). Extend `FETCH_PROVIDER_ORDER` to `["jina-reader", "firecrawl"]`. The
  fetch handler must check the FETCH provider's enabled state (not just Jina's).
- **Dual config cards on the detail page:** Firecrawl's ProviderDetailPage must show
  BOTH a "Search Configuration" card (for /v1/search) AND a "Fetch Configuration"
  card (for /v1/web/fetch) — not only the Search card. A provider with only one
  role shows only that role's card.
- Find where the provider's category/roles are defined (`ProviderItem.category`, from
  `staticCfg.category` in the backend admin /config response) and make it support
  multiple roles for Firecrawl (and any other provider that does both). If the
  backend only sends a single category string, extend it (e.g. a roles array) rather
  than hacking it in the frontend alone.

Acceptance: the Providers page shows a single Search & Fetch group (no separate Web
Search / Web Fetch section headings); Firecrawl's card shows BOTH a Search badge and
a Fetch badge; Tavily, Exa, Serper show Search; Jina Reader shows Fetch. Filtering
by "Search & Fetch" still shows all five. POST /v1/web/fetch returns Jina Markdown
normally and falls back to Firecrawl scrape when Jina fails (with a Firecrawl key
configured). Firecrawl's detail page shows both a Search Configuration and a Fetch
Configuration card.

## Bug 23 — EXAMPLE REQUEST on a search provider's detail page hardcodes the global active engine instead of the provider being viewed

User report (2026-12-01 22:19): on the Firecrawl detail page, the EXAMPLE REQUEST
curl in the Search Configuration card shows `"provider":"tavily"` instead of
`"provider":"firecrawl"`.

Root cause (verified at 97b13ee): the example is generated by the backend
(`/admin/search/config` in src/admin/routes.ts) from the GLOBAL
`searchConfig.activeProvider` — `example.request.provider` and the curl body both
use `activeProvider`, and the sample response uses `activeProvider === "auto" ?
"tavily" : activeProvider`. It never looks at which provider's detail page is open,
so every search provider's page shows the same example (the global active engine,
or "tavily" when the global setting is "auto").

Fix: the example on a provider's detail page must use THAT provider's ID. Preferred:
the backend `/admin/search/config` endpoint accepts an optional provider (e.g.
`?provider=<id>`) and generates the example (request, curl, sample response) for
that provider; ProviderDetailPage passes its own `provider.id`. Do not do a
string-replace of "tavily" inside the curl text in the frontend. The global
"active engine" example in Settings (if any) keeps using the global activeProvider.

Acceptance: opening the Firecrawl detail page shows `"provider":"firecrawl"` in the
EXAMPLE REQUEST (request, curl and sample response); opening Exa shows
`"provider":"exa"`; opening Tavily shows `"provider":"tavily"`.

## Bug 24 — "Use as active engine" can be clicked for a search provider with 0 connections (no key), then /v1/search fails

User report (2026-12-01 22:19): Firecrawl has 0 connections (no API key). The orange
"Use as active engine" button on its detail page can still be clicked, setting it as
the active search engine — then calling /v1/search fails because there is no key.

Root cause (verified at 97b13ee): ProviderDetailPage.tsx `handleMakeActiveSearch`
POSTs `{ activeProvider: provider.id }` to `/api/admin/search` with NO check for
whether the provider has a key/connection. The frontend already knows the provider's
connection state (`keyCount`, `hasEnvKey`, credentials) but does not use it here.

Fix: if the provider requires a key (`requiresKey`) and has no stored key and no env
key (0 connections), disable the "Use as active engine" button and show a hint such
as "Add a connection first" (or, at minimum, show a warning confirm before setting
it active). Keyless providers (e.g. Jina Reader, DuckDuckGo fallback) are unaffected
— the button stays enabled for them. Optionally also validate on the backend POST
/api/admin/search (reject setting an active provider that has no usable key), but the
frontend disable + hint is the primary fix.

Acceptance: on a search provider's detail page with 0 connections and a required key,
the "Use as active engine" button is disabled (or warns) with a visible "Add a
connection first" hint; it cannot be set active. After adding a key, the button
becomes enabled. Keyless providers are unaffected.

## Bug 25 — Quota Tracker lists every configured connection, even providers with no quota data (clutter)

User report (2026-12-01 22:22, Quota Tracker screenshot): whatever is configured in
the project gets pulled into the Quota Tracker — every provider/connection appears
there, even ones that expose no quota data. In the screenshot, 9 of 12 cards show
only a placeholder ("Connected — Google AI Studio does not expose a quota API",
"Connected (river) — no rate-limit headers exposed on /models", etc.) and no usable
quota information. Only Antigravity #1 and GitHub Copilot show real quota buckets.

Root cause (verified at 97b13ee): `listQuotaConnections` (src/admin/quotaTracker.ts:557)
iterates over ALL providers in PROVIDER_REGISTRY + custom providers and pushes an
entry for EVERY stored credential, with no filtering — it only tags
`quotaSupported: QUOTA_SUPPORTED_PROVIDERS.has(prov.id)`. `fetchConnectionQuota`
then falls through to a generic /models probe for unsupported providers, returning
`{ quotas: [], quotaSupported: false, message: "Connected (...) — no rate-limit
headers exposed on /models." }`. The frontend (QuotaPage.tsx) renders a card for
every connection in the list, showing the placeholder message when there are no
quotas.

Fix: the Quota Tracker should only list connections that actually have quota data to
show. Preferred: `listQuotaConnections` only returns connections whose provider is in
QUOTA_SUPPORTED_PROVIDERS (quotaSupported=true) — a provider with no quota API or
rate-limit headers does not belong in a quota tracker. If the team wants to keep the
"connected" visibility, move the unsupported connections into a separate collapsed
section ("Connected providers without quota data") at the bottom, hidden by default,
instead of full cards in the main grid. Do not keep rendering a full card with only a
placeholder message for every configured key.

Acceptance: the Quota Tracker main grid shows only connections with real quota data
(quota buckets, rate limits, or balances); providers without a quota API (Gemini AI
Studio, River, CoArena, Nvidia NIM, Pollinations, Test, etc.) do not appear as full
cards in the main grid (either absent entirely, or in a collapsed "no quota data"
section). The filter/sort controls still work on the remaining cards.

## Feature 5 — Provider detail: redesign the Endpoint card as a Config card (read-only default + two-step custom override, collapsed lower sections, fewer Save buttons)

User request (2026-12-01 22:31, Google Gemini provider detail screenshot): redesign
the "Endpoint" card on the provider detail page.
- Rename the card title from "Endpoint" to "Config", with "Endpoint" as the first
  section inside it.
- Endpoint section: show ONLY the default endpoint URL (read-only), with an Edit
  button beside it. Click Edit → the button label changes to "Custom Override".
  Click it once more → the endpoint field becomes editable. If the field is left
  empty, it reverts to the default endpoint. Once edited, the custom-endpoint area
  shows a Save button (to save the custom endpoint).
- The lower sections (Key Rotation / round-robin strategy, Proxy Pool Assignment)
  should be collapsed/compacted (collapsed by default, expandable).
- Do not overuse Save buttons — the card currently has one Save per section.

Current behavior (verified at 97b13ee, ProviderDetailPage.tsx): the card is titled
"Endpoint" (`<Card title={t("providers.endpoint")}>`) and contains an
always-editable "Custom Base URL Override" input (placeholder = default, hint =
"Default: <defaultBaseUrl>") with a Save button + a Reset button, then a Key
Strategy section (dropdown + its own Save), then a Proxy Pool Assignment section
(two dropdowns + its own Save), then an Egress Relay URL section (input + its own
Save + Reset) — FOUR Save buttons in one card. The lower sections are always fully
expanded.

Fix:
- Rename the card to "Config" (title + icon), keep "Endpoint" as the first section
  heading inside it.
- Endpoint section: display the effective endpoint as read-only text (the default
  URL when no override is set, the custom URL when one is). Beside it, an Edit
  button. First click → the button label becomes "Custom Override". Second click →
  the endpoint becomes an editable input. An empty input means "use the default"
  (same as the existing reset behavior — clearing it reverts to the default
  endpoint). Show the Save button only when there is an unsaved custom-endpoint
  change; otherwise no Save button is visible for this section.
- Collapse the Key Rotation and Proxy Pool Assignment sections by default (a
  disclosure/accordion the user expands when needed); keep their current controls
  and behavior inside. The Egress Relay URL (advanced) section should also be
  collapsed by default.
- Reduce Save buttons across the card: no per-section Save button that is always
  visible. Prefer one Save per card (or Save shown only when a section has unsaved
  changes). Do not leave four always-visible Save buttons.

Acceptance: the provider detail page shows a "Config" card whose first section is
"Endpoint" displaying the default URL read-only with an Edit button; the two-click
flow (Edit → "Custom Override" → editable input) works; clearing the input reverts
to the default; Save appears only when there is a custom-endpoint change. Key
Rotation, Proxy Pool Assignment and Egress Relay URL are collapsed by default and
expandable. The card has at most one visible Save button at a time.

## Rules

- Work only in /home/admin/gateways/edge-router. Do NOT deploy, push, or commit.
- Typecheck + tests must pass.
- Do not change stored credentials, keys, or config values. No secrets in code/tests.
