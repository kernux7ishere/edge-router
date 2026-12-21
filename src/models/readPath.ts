/**
 * Read path for the compiled model routes (Phase 4).
 *
 * `handleRoutedRequest` runs before the legacy handlers. It:
 *  1. resolves the endpoint → `kind` bit;
 *  2. peeks the model name from the head/tail of the stream (never parses it);
 *  3. looks the name up in `model:route:*` (isolate cache, SWR, negative cache);
 *  4. checks the kind bitmask, picks targets (429 cooldown + ctx filter) and
 *     forwards the request to the provider with its REAL upstream id;
 *  5. returns `null` whenever anything is unknown (no route, non-chat endpoint,
 *     provider not usable), so the caller falls back to the legacy handlers.
 *
 * Native pass-through: for `/v1/decisions`, `/v1/rerank` and other non-chat
 * endpoints the client's payload is forwarded untouched; the Cloudflare AI
 * adapter receives the native payload via `env.AI.run(model, input)`.
 */

import type { Context } from "hono";
import { egressSettingFor, getAdminConfigShared, getStoredProviderCredentials } from "@/admin/store";
import type { AdminConfig } from "@/admin/store";
import { getProviderConfig } from "@/config/providers";
import { normalizeProviderId } from "@/config/providerAliases";
import { executeProviderRequest } from "@/adapters/dispatch";
import { getProviderCredentials, markKeyModelUnavailable, markKeyRateLimited, selectCredentialForAttempt } from "@/routing/keyPool";
import { isProviderAvailable } from "@/routing/circuitBreaker";
import { proxiedFetch } from "@/config/upstreamProxy";
import { resolveRequestProxy } from "@/routing/proxyResolver";
import type { ChatCompletionRequest } from "@/types/openai";
import type { AuthPrincipal } from "@/admin/auth";
import { authorizeApiRequest, recordRequestUsage } from "@/routing/cascade";
import type { EnvBindings } from "@/types/provider";
import { KIND } from "@/models/types";
import {
  coolDown,
  endpointBit,
  getRoute,
  isNegativeCached,
  peekModelName,
  pickTargets,
  readMultipartModel,
  readModelValue,
  retryAfterSeconds,
  routeSupportsEndpoint,
} from "./routeCache";
import { routeTargetsForBit, upstreamModelId, type CompiledRoute, type ModelTargetInput } from "./compile";
import { canonicalId } from "./normalize";
import { isModelAllowed, isPrincipalRestricted } from "@/admin/auth";

/** Number of times the read path fell back to the legacy handlers. */
let legacyFallbacks = 0;

export function readPathStats(): { legacyFallbacks: number } {
  return { legacyFallbacks };
}

export function resetReadPathStats(): void {
  legacyFallbacks = 0;
}

const NATIVE_ENDPOINTS = new Set([
  "/v1/embeddings",
  "/v1/images/generations",
  "/v1/images/edits",
  "/v1/audio/transcriptions",
  "/v1/audio/speech",
  "/v1/audio/translations",
  "/v1/decisions",
  "/v1/rerank",
]);

/** Endpoints the read path resolves routes for (chat is delegated to the cascade). */
const ROUTED_LEGACY = new Set([
  "/v1/embeddings",
  "/v1/images/generations",
  "/v1/decisions",
  "/v1/rerank",
  "/v1/chat/completions",
]);

/** Chat surfaces keep their adapters/streaming; only the route is resolved here. */
export const CHAT_SURFACES = new Set(["/v1/chat/completions"]);

/** `/v1/messages` + `/v1/responses` are planned by chat too (kind gate only). */
const PATH_FOR_CHAT_PLAN = new Set(["/v1/chat/completions", "/v1/messages", "/v1/responses"]);

let compiledRoutesProbe: { until: number; exists: boolean } | null = null;

/** Cheap probe (isolate-level, 5 min) so untouched deployments keep zero work. */
async function hasCompiledRoutes(kv: import("./dict").DictKv): Promise<boolean> {
  if (compiledRoutesProbe && compiledRoutesProbe.until > Date.now()) return compiledRoutesProbe.exists;
  let exists = false;
  try {
    const raw = await kv.get("model:meta");
    exists = typeof raw === "string" && raw.length > 2;
  } catch {
    exists = false;
  }
  compiledRoutesProbe = { until: Date.now() + 5 * 60_000, exists };
  return exists;
}

/** Chat keeps its own body pipeline; the route is resolved from a copy. */
async function planChatRoute(c: Context<{ Bindings: EnvBindings; Variables: Variables }>, path: string): Promise<Response | null> {
  const kv = c.env.OMNI_KEYS as unknown as import("./dict").DictKv | undefined;
  // No compiled routes at all: skip the peek so the legacy body pipeline is
  // untouched (and a body that cannot be cloned is not consumed).
  if (!kv || !(await hasCompiledRoutes(kv))) return null;
  let copy: Request;
  try {
    copy = c.req.raw.clone();
  } catch {
    legacyFallbacks++;
    return null;
  }
  // This body is never forwarded (the legacy pipeline keeps the original
  // request), so stop reading the clone as soon as the name is known.
  const { model } = await peekModelName(copy, { cancelAfterPeek: true });
  if (!model) {
    legacyFallbacks++;
    return null;
  }
  let waitCtx: { waitUntil(p: Promise<unknown>): void } | undefined;
  try {
    waitCtx = c.executionCtx;
  } catch {
    waitCtx = undefined;
  }
  const route = await getRoute(kv, model, waitCtx);
  if (!route) {
    legacyFallbacks++;
    return null;
  }
  if (!routeSupportsEndpoint(route, path)) {
    return errorBody(400, unsupportedMessage(model, route.k, path), "model_not_supported_on_endpoint");
  }
  const contentLength = Number(c.req.header("content-length") || 0);
  // R6: only targets whose own kind serves this endpoint (the route kind is
  // the union of the group's kinds). R7: the ctx filter uses each target's own
  // window, so a small member no longer costs the large ones their fallback.
  const picked = pickTargets(route, {
    contentLength: Number.isFinite(contentLength) ? contentLength : 0,
    kind: endpointBit(path),
  });
  if (picked.length === 0) {
    return errorBody(429, "Every provider for this model is rate-limited. Retry later.", "all_targets_cooling_down");
  }
  const allowed = principalAllowedTargets(c.get("principal"), picked);
  if (allowed.length === 0) return forbiddenTargets(model);
  const targets = planTargets(route, allowed);
  c.set("routePlan", { name: model, targets, kind: route.k, ctx: route.x, checkedEndpoint: true });
  return null;
}

/**
 * Surfaces whose transform stays in the legacy handlers but still get the
 * `kind` bitmask check (a rerank/embedding model must not be called as chat).
 */
export const KIND_GATED_SURFACES = new Set(["/v1/messages", "/v1/responses"]);

/** The endpoint a model of this kind should be called on, if any. */
function endpointForKind(kind: number): string | null {
  if (kind & KIND.CHAT) return "/v1/chat/completions";
  if (kind & KIND.DECISION) return "/v1/decisions";
  if (kind & KIND.EMBEDDING) return "/v1/embeddings";
  if (kind & KIND.RERANK) return "/v1/rerank";
  if (kind & KIND.IMAGE) return "/v1/images/generations";
  if (kind & KIND.STT) return "/v1/audio/transcriptions";
  if (kind & KIND.TTS) return "/v1/audio/speech";
  if (kind & KIND.MODERATION) return "/v1/moderations";
  return null;
}

/** Names the model's kind and the endpoint that serves it (Feature 8). */
function unsupportedMessage(model: string, kind: number, path: string): string {
  const kindName =
    kind === KIND.NONE
      ? "not routable"
      : [
          kind & KIND.CHAT ? "chat" : null,
          kind & KIND.DECISION ? "decision" : null,
          kind & KIND.EMBEDDING ? "embedding" : null,
          kind & KIND.RERANK ? "rerank" : null,
          kind & KIND.IMAGE ? "image" : null,
          kind & KIND.STT ? "speech-to-text" : null,
          kind & KIND.TTS ? "text-to-speech" : null,
          kind & KIND.MODERATION ? "moderation" : null,
        ]
          .filter(Boolean)
          .join(", ") || "unknown";
  const target = endpointForKind(kind);
  const where = target && target !== path ? ` Use POST ${target} instead.` : "";
  return `Model '${model}' has kind "${kindName}" and cannot be called on ${path}.${where}`;
}

interface TargetContext {
  providerId: string;
  upstream: string;
}

type Variables = {
  adminConfig?: AdminConfig;
  principal?: AuthPrincipal | null;
  routePlan?: import("@/routing/cascade").RouteDispatchPlan;
};

function corsHeaders(requestId: string): Headers {
  return new Headers({
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "X-EdgeRouter-Route": "1",
    "X-Request-Id": requestId,
  });
}

function errorBody(status: number, message: string, code: string): Response {
  return Response.json(
    { error: { message, type: status >= 500 ? "api_error" : "invalid_request_error", code } },
    { status },
  );
}

/**
 * Virtual-key gate for the non-chat read path (P0-2): the compiled endpoints
 * used to dispatch straight to the provider with no allowlist, RPM, budget or
 * usage. Chat/decide go through the cascade, which enforces them itself.
 */
/**
 * The same gate without a model — used by endpoints the read path does not own
 * (`/v1/decide`, media handlers) so a restricted key still hits the allowlist
 * for its body.model and the rate/budget limits.
 */
const UTILITY_READ_PATHS = new Set([
  "/v1/embeddings",
  "/v1/rerank",
  "/v1/decisions",
  "/v1/moderations",
]);

export async function guardApiRequest(
  c: any,
  model?: string,
  options: { isUtilityEndpoint?: boolean } = {},
): Promise<Response | null> {
  const principal = c.get?.("principal") as AuthPrincipal | null | undefined;
  if (!principal) return null;

  const adminCfg = (c.get?.("adminConfig") as AdminConfig | undefined) ?? (await getAdminConfigShared(c.env));
  let ctx: ExecutionContext | undefined;
  try {
    ctx = c.executionCtx as ExecutionContext;
  } catch {
    ctx = undefined;
  }
  return authorizeApiRequest({ model }, c.env, adminCfg, principal, ctx, false, options);
}

async function guardRoutedRequest(
  c: Context<{ Bindings: EnvBindings; Variables: Variables }>,
  model: string,
  isUtilityEndpoint = false,
): Promise<Response | null> {
  const principal = c.get("principal");
  if (!principal) return null;
  const adminCfg = (c.get("adminConfig") as AdminConfig | undefined) ?? (await getAdminConfigShared(c.env));
  let ctx: ExecutionContext | undefined;
  try {
    ctx = c.executionCtx as ExecutionContext;
  } catch {
    ctx = undefined;
  }
  return authorizeApiRequest({ model }, c.env, adminCfg, principal, ctx, false, { isUtilityEndpoint });
}

/**
 * Targets a restricted principal may call (P0-3/R8): the allowlist is checked
 * per `provider/upstream`, so an allowed model never leaks to a provider the key
 * is not allowed to use. A master/unrestricted key keeps every target.
 */
function principalAllowedTargets(
  principal: AuthPrincipal | null | undefined,
  targets: Array<[string, string]>,
  isUtilityEndpoint = false,
): Array<[string, string]> {
  if (!principal || !isPrincipalRestricted(principal)) return targets;
  if (isUtilityEndpoint && principal.kind === "virtual" && principal.allowUtilityEndpoints === true) {
    return targets;
  }
  return targets.filter(([provider, upstream]) =>
    isModelAllowed(principal, `${normalizeProviderId(provider)}/${upstream}`, normalizeProviderId(provider)),
  );
}

/** The route plan's targets keep their own kind (R6); 2-tuples stay compact. */
function planTargets(route: CompiledRoute, targets: Array<[string, string]>): Array<[string, string, number?]> {
  return targets.map(([provider, upstream]) => {
    const entry = route.t.find((target) => target[0] === provider && target[1] === upstream);
    const kind = entry?.[2];
    return typeof kind === "number" ? ([provider, upstream, kind] as [string, string, number]) : ([provider, upstream] as [string, string]);
  });
}

/** 401/403/404: the target is unusable, another target may still serve it. */
function isTargetScopeStatus(status: number): boolean {
  return status === 401 || status === 403 || status === 404;
}

function forbiddenTargets(model: string): Response {
  return errorBody(
    403,
    `Model '${model}' has no provider allowed for this key.`,
    "model_not_allowed",
  );
}

/**
 * Peek a clone of `request`. The replay stream it returns is the body the
 * routed dispatch forwards; the original request keeps its own untouched body
 * for the legacy fallthrough.
 */
async function peekForEndpointClone(
  request: Request,
  path: string,
): Promise<{ model: string | null; body: ReadableStream<Uint8Array> | null } | null> {
  let clone: Request;
  try {
    clone = request.clone();
  } catch {
    return null;
  }
  return peekForEndpoint(clone, path);
}

/** Reads the model for the endpoint without parsing the body. */
async function peekForEndpoint(
  request: Request,
  path: string,
): Promise<{ model: string | null; body: ReadableStream<Uint8Array> | null }> {
  if (path === "/v1/audio/transcriptions") {
    const peeked = await peekModelName(request, { headBytes: 8 * 1024, tailBytes: 8 * 1024 });
    if (peeked.model) return peeked;
    // Multipart: look for `name="model"` in the already-consumed windows. The
    // helper above returns a replay stream; read it once for the multipart form.
    if (!peeked.body) return { model: null, body: null };
    const text = await new Response(peeked.body).text();
    const model = readMultipartModel(text);
    return {
      model,
      body: new Response(text).body,
    };
  }
  return peekModelName(request);
}

/**
 * Translates an OpenAI embeddings body to what `env.AI.run` expects (P1-A6):
 * Workers AI takes `{text: string | string[]}` (and optional pooling), while
 * OpenAI clients send `{input}`. The other native surfaces already share the
 * Workers AI field names (`{documents}` for rerank, `{prompt}` / `{messages}`).
 */
export function workersAiEmbeddingInput(input: unknown): Record<string, unknown> {
  const source = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const raw = source.input ?? source.text;
  let text: string | string[] | null = null;
  if (typeof raw === "string") text = raw;
  else if (Array.isArray(raw)) text = raw.map((item) => (typeof item === "string" ? item : JSON.stringify(item)));
  else if (typeof raw === "number") text = String(raw);
  if (text === null) throw new Error("'input' is required (an OpenAI embeddings body must carry input)");
  const out: Record<string, unknown> = { text };
  if (source.pooling !== undefined) out.pooling = source.pooling;
  return out;
}

/**
 * Workers AI rejects unknown properties (`Additional or unevaluated properties
 * '/model'`): fields that only served routing (`model`) must not reach the
 * binding (unify brief §4).
 */
export function stripRoutingFields(input: Record<string, unknown>): Record<string, unknown> {
  const { model: _model, ...rest } = input;
  return rest;
}

/** Native payload for one provider; URLs (e.g. `/v1/embeddings`) keep `/v1`. */
const NATIVE_URL_PATHS: Record<string, string> = {
  "/v1/embeddings": "/embeddings",
  "/v1/audio/translations": "/audio/translations",
  "/v1/audio/transcriptions": "/audio/transcriptions",
  "/v1/audio/speech": "/audio/speech",
  "/v1/images/generations": "/images/generations",
  "/v1/images/edits": "/images/edits",
  "/v1/decisions": "/decisions",
  "/v1/rerank": "/rerank",
};

/**
 * Native pass-through for non-chat payloads.
 *
 * Cloudflare AI models take the client's shape directly (`{documents}` for
 * rerank, `{prompt}` / `{messages}` for others) — except embeddings, whose
 * Workers AI payload is translated (P1-A6); everything else is forwarded to the
 * provider's base URL unchanged.
 */
async function forwardNative(
  env: EnvBindings,
  adminCfg: AdminConfig,
  providerId: string,
  upstream: string,
  path: string,
  body: ReadableStream<Uint8Array> | null,
  headers: Headers,
  signal: AbortSignal,
  chosen?: { apiKey: string } | null,
): Promise<Response | null> {
  const config = getProviderConfig(providerId);
  if (!config && !adminCfg.customProviders?.[providerId]) return null;
  if (providerId === "cloudflare-ai") {
    if (!env.AI) return errorBody(503, "Cloudflare Workers AI binding (env.AI) is missing.", "workers_ai_unavailable");
    const text = body ? await new Response(body).text() : "";
    const parsed: unknown = text ? JSON.parse(text) : {};
    let input: Record<string, unknown>;
    try {
      input =
        path === "/v1/embeddings"
          ? workersAiEmbeddingInput(parsed)
          : stripRoutingFields((parsed ?? {}) as Record<string, unknown>);
    } catch (err: unknown) {
      return errorBody(400, err instanceof Error ? err.message : String(err), "input_invalid");
    }
    // Workers AI errors are surfaced as 502 with the upstream message instead
    // of being swallowed into "All targets failed" (P1-A6).
    let output: unknown;
    try {
      output = await env.AI.run(upstream as never, input as never);
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err);
      return errorBody(502, `Workers AI model '${upstream}' failed: ${detail}`, "workers_ai_error");
    }
    // Some models answer with a Response (binary/image output).
    if (output instanceof Response) {
      return new Response(output.body, {
        status: output.status,
        headers: { "Content-Type": output.headers.get("Content-Type") || "application/json" },
      });
    }
    return new Response(JSON.stringify(output), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }

  const credential = chosen ?? (await getProviderCredentials(env, providerId))[0];
  if (!credential) return errorBody(503, `No usable credential for ${providerId}.`, "no_credential");
  const token = credential.apiKey;
  const base = (
    adminCfg.customProviders?.[providerId]?.baseUrl ||
    config?.baseUrl ||
    ""
  ).replace(/\/+$/, "");
  // No base URL: the target cannot serve the request (not a client error).
  if (!base) return null;
  // Base URLs usually already carry the API version (`https://api.x/v1`), so
  // re-adding `/v1/...` produced `/v1/v1/embeddings` (P1-A6).
  const endpoint = NATIVE_URL_PATHS[path] ?? path.replace(/^\/v1/, "");
  const target = `${base}${endpoint}`;
  const outHeaders = new Headers(headers);
  outHeaders.set("Content-Type", "application/json");
  outHeaders.set("Authorization", `Bearer ${token}`);
  const { relayUrl, upstreamProxyUrl } = resolveRequestProxy(adminCfg, providerId, credential);
  return proxiedFetch(target, { method: "POST", headers: outHeaders, body, signal }, relayUrl, upstreamProxyUrl);
}

/**
 * Route lookup that is independent of the string form the client used.
 *
 * `@cf/baai/bge-large-en-v1.5` (bare), `cloudflare-ai/@cf/baai/...` and the
 * canonical short id all resolve to the same compiled row (unify brief §4).
 * Tries the name as given, then each equivalent form, then the canonical id
 * across the providers that serve it.
 */
export async function getRouteNormalized(
  kv: import("./dict").DictKv,
  model: string,
  ctx?: { waitUntil(p: Promise<unknown>): void },
): Promise<CompiledRoute | null> {
  const trimmed = model.trim();
  if (!trimmed) return null;
  const forms = new Set<string>([trimmed, trimmed.toLowerCase()]);
  const stripped = trimmed.replace(/^cloudflare-ai\//i, "").replace(/^cf\//i, "");
  forms.add(stripped);
  if (!stripped.startsWith("@cf/") && /^[a-z0-9._-]+$/i.test(stripped) && stripped.includes("/") === false) {
    forms.add(`@cf/${stripped}`);
  }
  for (const form of forms) {
    const route = await getRoute(kv, form, ctx);
    if (route) return route;
  }
  // Canonical id: `llama-3.1-8b-instruct-fp8` → `llama-3.1-8b-instruct`. Any
  // provider's pinned route for that canonical id is equivalent for routing
  // (the fallback group picks the targets).
  const canonical = canonicalId(trimmed, []);
  if (canonical && canonical !== trimmed.toLowerCase()) {
    const route = await getRoute(kv, canonical, ctx);
    if (route) return route;
    if (!canonical.startsWith("@cf/")) {
      const routeCf = await getRoute(kv, `@cf/${canonical}`, ctx);
      if (routeCf) return routeCf;
    }
  }
  return null;
}

/**
 * Handles a request through the compiled routes.
 *
 * Returns `null` when the legacy handler should take over (unknown route,
 * endpoint not managed by routes, or a provider that cannot serve the request).
 */
export async function handleRoutedRequest(c: Context<{ Bindings: EnvBindings; Variables: Variables }>): Promise<Response | null> {
  const path = new URL(c.req.url).pathname.replace(/\/+$/, "") || "/";
  const bit = endpointBit(path);
  if (bit === 0) return null;
  // `/v1/messages` + `/v1/responses` are kind-gated but never routed here.
  if (!ROUTED_LEGACY.has(path) && !PATH_FOR_CHAT_PLAN.has(path)) return null;

  const kv = c.env.OMNI_KEYS as unknown as import("./dict").DictKv | undefined;
  if (!kv) return null;

  const requestId = crypto.randomUUID();
  // Chat surfaces keep the legacy body handling (large-body fast path, peeking
  // rules), so the body is only peeked for the endpoints this handler owns.
  if (PATH_FOR_CHAT_PLAN.has(path)) {
    // Chat surfaces keep the legacy body pipeline; only the route is resolved.
    return await planChatRoute(c, path);
  }
  // The peek reads a *clone* and returns a replay of it, so the request body
  // itself is never consumed: when this handler returns `null` the legacy
  // handler reads `c.req.raw` and must find it intact (unify brief §4).
  const peeked = await peekForEndpointClone(c.req.raw, path);
  if (!peeked) {
    legacyFallbacks++;
    return null;
  }
  if (!peeked.model) {
    legacyFallbacks++;
    return null;
  }
  const isUtility = UTILITY_READ_PATHS.has(path);
  const refused = await guardRoutedRequest(c, peeked.model, isUtility);
  if (refused) return refused;

  // `c.executionCtx` throws outside a real Worker invocation (tests).
  let waitCtx: { waitUntil(p: Promise<unknown>): void } | undefined;
  try {
    waitCtx = c.executionCtx;
  } catch {
    waitCtx = undefined;
  }
  const route = await getRouteNormalized(kv, peeked.model, waitCtx);
  if (!route) {
    legacyFallbacks++;
    return null;
  }
  if (!routeSupportsEndpoint(route, path)) {
    return errorBody(
      400,
      `Model '${peeked.model}' is not supported on this endpoint.`,
      "model_not_supported_on_endpoint",
    );
  }

  const contentLength = Number(c.req.header("content-length") || 0);
  // R6/R7 + P0-3: per-target kind/ctx and the key's provider allowlist.
  const selected = selectRoutedTargets(c, route, bit, contentLength, path, peeked.model);
  if (selected instanceof Response) return selected;

  return dispatchRoutedTargets(c, route, {
    path,
    body: peeked.body ?? c.req.raw.body,
    headers: new Headers(c.req.raw.headers),
    targets: selected,
    waitCtx,
    requestId,
  });
}

/** Picks the targets of a route for one endpoint (kind, ctx, allowlist). */
export function selectRoutedTargets(
  c: { get(key: string): unknown },
  route: CompiledRoute,
  bit: number,
  contentLength: number,
  path: string,
  model: string,
): Array<[string, string]> | Response {
  const picked = pickTargets(route, { contentLength: Number.isFinite(contentLength) ? contentLength : 0, kind: bit });
  if (picked.length === 0) {
    if (bit !== 0 && route.t.length > 0 && routeTargetsForBit(route, bit).length === 0) {
      return errorBody(400, `Model '${model}' has no target that serves ${path}.`, "model_not_supported_on_endpoint");
    }
    return errorBody(429, "Every provider for this model is rate-limited. Retry later.", "all_targets_cooling_down");
  }
  const allowed = principalAllowedTargets(
    c.get("principal") as AuthPrincipal | null | undefined,
    picked,
    UTILITY_READ_PATHS.has(path),
  );
  if (allowed.length === 0) return forbiddenTargets(model);
  return allowed.map(([provider, upstream]) => [provider, upstream] as [string, string]);
}

export interface RoutedDispatchOptions {
  /** Endpoint used for native translation (`/v1/decisions`, `/v1/embeddings`, …). */
  path: string;
  /** Request body to forward (already a replay when the caller peeked). */
  body: ReadableStream<Uint8Array> | null;
  headers: Headers;
  targets: Array<[string, string]>;
  waitCtx?: { waitUntil(p: Promise<unknown>): void };
  requestId: string;
  /** Record usage on success (default true). */
  record?: boolean;
  /** Timeout per target. */
  timeoutMs?: number;
  /** Overall budget for the failover chain (default: 3 × the per-target timeout). */
  deadlineMs?: number;
  /** Key rotation strategy for a provider (default `priority`). */
  keyStrategy?: "priority" | "round-robin" | "random" | "least-used";
}

/**
 * Dispatches a native payload through `targets` with failover (429 / 5xx /
 * 401 / 403 / 404) and returns the raw upstream response.
 */
export async function dispatchRoutedTargets(
  c: Context<{ Bindings: EnvBindings; Variables: Variables }>,
  route: CompiledRoute,
  options: RoutedDispatchOptions,
): Promise<Response> {
  const { path, body, headers, targets } = options;
  const waitCtx = options.waitCtx;
  const adminCfg = (c.get("adminConfig") as AdminConfig | undefined) ?? (await getAdminConfigShared(c.env));
  const isNative = NATIVE_ENDPOINTS.has(path);
  const timeoutMs = options.timeoutMs ?? 30_000;
  let lastResponse: Response | null = null;

  // The payload is buffered once so every target (and every key rotation of a
  // target) can be replayed without touching a locked/drained stream.
  let bodyText: string | null = null;
  if (body) {
    try {
      bodyText = await new Response(body).text();
    } catch {
      bodyText = null;
    }
  }
  const bodyFor = () => (bodyText !== null ? new Response(bodyText).body : null);
  const targetBodies: Array<ReadableStream<Uint8Array> | null> = [];
  for (let i = 0; i < targets.length; i++) targetBodies.push(bodyFor());
  // One budget for the whole failover chain, not per target: a dead provider
  // that hangs must not stretch the request to N × timeout (P2-R2).
  const chainBudget =
    Number((c.env as { READ_PATH_DEADLINE_MS?: string }).READ_PATH_DEADLINE_MS) > 0
      ? Number((c.env as { READ_PATH_DEADLINE_MS?: string }).READ_PATH_DEADLINE_MS)
      : timeoutMs * Math.min(targets.length, 3);
  const deadline = Date.now() + (options.deadlineMs ?? chainBudget);
  const triedKeys = new Set<string>();
  targetLoop:
  for (const [index, [providerIdRaw, upstream]] of targets.entries()) {
    const providerId = normalizeProviderId(providerIdRaw);
    if (Date.now() >= deadline) break;
    // A tripped provider is skipped without a request (P2-R2).
    if (!(await isProviderAvailable(c.env, providerId))) continue;
    // Several attempts per target: a 401/403 rotates to the provider's next key.
    for (let attempt = 0; attempt < 4; attempt++) {
    // A fresh replay per attempt: a rotated key must resend the whole body.
    const requestBody: ReadableStream<Uint8Array> | null = bodyFor();
    const remaining = Math.max(1_000, deadline - Date.now());
    const signal = AbortSignal.timeout(Math.min(timeoutMs, remaining));
    let credential: { apiKey: string } | null = null;
    try {
      // Cooldown/model-block aware key rotation, like the chat cascade — also
      // for native pass-throughs (P2-R2: the first credential used to be used
      // even while cooled down).
      credential = await selectCredentialForAttempt(
        c.env,
        providerId,
        upstream,
        triedKeys,
        options.keyStrategy ?? "priority",
      );
      if (!credential) continue;
      let response: Response;
      if (isNative) {
        const native = await forwardNative(
          c.env,
          adminCfg,
          providerId,
          upstream,
          path,
          requestBody,
          headers,
          signal,
          credential,
        );
        if (!native) continue;
        response = native;
      } else {
        const { relayUrl, upstreamProxyUrl } = resolveRequestProxy(adminCfg, providerId, credential);
        // Buffer first: a full read of the attempt's branch leaves it complete,
        // so the next key's replay (which drains it) starts from clean bytes.
        const chat = JSON.parse(bodyText ?? "{}") as ChatCompletionRequest;
        response = await executeProviderRequest({
          request: { ...chat, model: `${providerId}/${upstream}` },
          env: c.env,
          providerId,
          apiKey: credential.apiKey,
          modelName: upstream,
          customBaseUrl: adminCfg.customProviders?.[providerId]?.baseUrl,
          customProtocol: adminCfg.customProviders?.[providerId]?.protocol,
          proxyUrl: relayUrl,
          upstreamProxyUrl,
          egressSetting: egressSettingFor(adminCfg, providerId),
          signal,
        });
      }
      if (response.status === 429) {
        coolDown(providerId, upstream, retryAfterSeconds(response.headers));
        // Also stop other isolates picking the same key for an hour; the next
        // target may use a different one.
        await markKeyRateLimited(c.env, credential?.apiKey ?? "", 60);
        lastResponse = response;
        continue;
      }
      if (response.status >= 500 && !response.bodyUsed) {
        lastResponse = response;
        continue;
      }
      if (isTargetScopeStatus(response.status)) {
        // A dead key / model-for-this-key is retried on the provider's NEXT key
        // before moving on (chat does the same); the outer loop then continues.
        if (credential?.apiKey && (response.status === 401 || response.status === 403)) {
          triedKeys.add(credential.apiKey);
          continue;
        }
        lastResponse = response;
        continue;
      }
      if (options.record !== false) {
        recordRequestUsage(c.env, c.get("principal") as AuthPrincipal | null, providerId, 0, 0, waitCtx as ExecutionContext);
      }
      return withRouteHeaders(response, corsHeaders(options.requestId), route);
    } catch {
      continue targetLoop;
    }
    }
  }
  return lastResponse
    ? withRouteHeaders(lastResponse, corsHeaders(options.requestId), route)
    : errorBody(502, "All targets failed for this model.", "cascade_exhausted");
}

/**
 * The generic decision branch (unify brief §3): a decision model resolved
 * through its compiled route, dispatched natively. `null` when the model has
 * no route (the caller then lists the available decision models).
 */
export async function dispatchCompiledDecision(
  c: Context<{ Bindings: EnvBindings; Variables: Variables }>,
  body: Record<string, unknown>,
  clientModel: string,
): Promise<Response | null> {
  const kv = c.env.OMNI_KEYS as unknown as import("./dict").DictKv | undefined;
  if (!kv) return null;
  let waitCtx: { waitUntil(p: Promise<unknown>): void } | undefined;
  try {
    waitCtx = c.executionCtx;
  } catch {
    waitCtx = undefined;
  }
  const route = await getRouteNormalized(kv, clientModel, waitCtx);
  if (!route) return null;
  if (!routeSupportsEndpoint(route, "/v1/decisions")) {
    return errorBody(400, `Model '${clientModel}' is not a decision model.`, "model_not_supported_on_endpoint");
  }
  const picked = selectRoutedTargets(c, route, KIND.DECISION, 0, "/v1/decisions", clientModel);
  if (picked instanceof Response) return picked;
  return dispatchRoutedTargets(c, route, {
    path: "/v1/decisions",
    body: new Response(JSON.stringify(body)).body,
    headers: new Headers({ "Content-Type": "application/json" }),
    targets: picked,
    waitCtx,
    requestId: crypto.randomUUID(),
  });
}

function withRouteHeaders(response: Response, extra: Headers, route: CompiledRoute): Response {
  const headers = new Headers(response.headers);
  extra.forEach((value, key) => headers.set(key, value));
  headers.set("X-EdgeRouter-Route-Targets", String(route.t.length));
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export { readModelValue };
