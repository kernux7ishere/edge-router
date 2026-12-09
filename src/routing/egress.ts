/**
 * Egress routing (100% no-VPS, single Worker).
 *
 * Google's Gemini endpoints reject requests that egress from some regions
 * (e.g. Hong Kong colos answer "User location is not supported"). Every other
 * upstream the gateway talks to is either US-hosted (Groq, OpenRouter, Nvidia,
 * SambaNova, GitHub) or Asian-hosted (Alibaba, Kimi, GLM, and the admin's own
 * custom providers); sending an Asian provider through the US would add a
 * round trip for nothing.
 *
 * Which provider egresses where is **configuration**, not code: each provider
 * has a `providerSettings[id].egressMode` ("direct" | "do") and, when it uses a
 * Durable Object, an `egressRegion` (a Cloudflare location hint). With no
 * setting at all the historical behaviour is kept, so nothing needs migrating:
 *
 *   gemini        ──► EgressDO (name "gemini-<region>") ──► upstream
 *   every other   ──► direct fetch from this Worker
 *
 * The Durable Object is a pure pass-through: the request stream (JSON body or
 * multi-MB upload) is handed to `fetch` untouched and the upstream `Response`
 * is returned as-is, so streamed SSE is never buffered in the DO. Each DO id is
 * pinned to one location for its lifetime, which is what keeps the egress IP
 * (and therefore Google's view of the account) stable.
 *
 * No sub-workers are involved: this removes the external service bindings
 * (`GEMINI_EGRESS` / `AGY_EGRESS`) that required deploying separate Workers
 * (and failed with `[code: 10143]` when they were missing).
 */

import { redactSecrets, validateSafeOutboundUrl } from "@/config/urlSafety";
import type { EnvBindings } from "@/types/provider";

/** How one provider reaches its upstream. */
export type EgressMode = "direct" | "do";

/** Where a request actually egressed from (diagnostic header value). */
export type EgressPath = `do-${string}` | "direct";

export interface EgressSetting {
  mode?: EgressMode;
  region?: string;
  /** Optional DO shard count (>1 distributes across `<provider>-<region>-<n>`). Defaults to 1. */
  shardCount?: number;
}

/**
 * Cloudflare Durable Object location hints (the documented set). Anything else
 * is rejected when the admin saves the provider.
 */
export const EGRESS_REGIONS = [
  "wnam",
  "enam",
  "sam",
  "weur",
  "eeur",
  "apac",
  "apac-ne",
  "apac-se",
  "oc",
  "afr",
  "me",
] as const;

export type EgressRegion = (typeof EGRESS_REGIONS)[number];

const EGRESS_REGION_SET: ReadonlySet<string> = new Set(EGRESS_REGIONS);

export function isEgressRegion(value: string | undefined | null): value is EgressRegion {
  return typeof value === "string" && EGRESS_REGION_SET.has(value);
}

export function isEgressMode(value: unknown): value is EgressMode {
  return value === "direct" || value === "do";
}

/** Location hint used when a provider asks for the DO without naming one. */
export const DEFAULT_EGRESS_REGION: EgressRegion = "wnam";

/** Providers that used to be pinned to the DO before the setting existed. */
const LEGACY_DO_PROVIDERS: ReadonlySet<string> = new Set(["gemini"]);

/**
 * The effective egress route of a provider: its stored setting, or the
 * historical default (`gemini` → DO in `wnam`, everything else → direct).
 */
export function resolveEgress(providerId: string, setting?: EgressSetting): {
  mode: EgressMode;
  region: EgressRegion;
} {
  const mode = isEgressMode(setting?.mode) ? setting.mode : LEGACY_DO_PROVIDERS.has(providerId) ? "do" : "direct";
  const region = isEgressRegion(setting?.region) ? setting.region : DEFAULT_EGRESS_REGION;
  return { mode, region };
}

const shardCounters = new Map<string, number>();

/** DO namespace names are per-target so two targets never share a location. */
export function egressDoName(providerId: string, regionHint: string, shardCount = 1): string {
  const count = Number.isFinite(shardCount) ? Math.floor(shardCount) : 1;
  if (count <= 1) return `${providerId}-${regionHint}`;
  const base = `${providerId}-${regionHint}`;
  const next = shardCounters.get(base) ?? 0;
  shardCounters.set(base, (next + 1) % count);
  return `${base}-${next}`;
}

/** Horizontal diagnostic header set on every upstream response. */
export const EGRESS_HEADER = "X-EdgeRouter-Egress";
export const EGRESS_LOCATION_HEADER = "X-EdgeRouter-Egress-Location";

/** Kept for callers that need the legacy default location (US West). */
export const GEO_EGRESS_LOCATION = DEFAULT_EGRESS_REGION;

/**
 * Send `request` to `targetUrl` through the funnel that is correct for
 * `providerId`.
 *
 * - setting `do` + EGRESS binding (or the Cloudflare `ctx.exports` entrypoint,
 *   which works in local dev and Wrangler versions where the DO binding is not
 *   surfaced on `env`) → Durable Object pinned to the configured region
 * - anything else → direct fetch
 *
 * `directFetch` is injectable so tests can assert the routing decision without
 * network access.
 */
export async function egressFetch(
  env: EnvBindings | undefined,
  providerId: string,
  targetUrl: string,
  init: RequestInit,
  directFetch: typeof fetch = fetch,
  setting?: EgressSetting,
): Promise<{ response: Response; egress: EgressPath }> {
  const egress = env?.EGRESS ?? env?.ctx?.exports?.EgressDO;
  const route = resolveEgress(providerId, setting);
  if (route.mode === "do" && egress) {
    const stub = egress.getByName(egressDoName(providerId, route.region, setting?.shardCount), {
      locationHint: route.region,
    });
    return { response: await stub.fetch(targetUrl, init), egress: `do-${route.region}` };
  }
  return { response: await directFetch(targetUrl, init), egress: "direct" };
}

/** Adds the diagnostic headers to a response without touching its body. */
export function tagEgressHeaders(
  response: Response,
  egress: EgressPath,
  _providerId?: string,
): Response {
  // A 101/204 response has no body; re-wrapping it is still safe.
  const headers = new Headers(response.headers);
  headers.set(EGRESS_HEADER, egress);
  if (egress.startsWith("do-")) headers.set(EGRESS_LOCATION_HEADER, egress.slice(3));
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Throw away rejected work: if the DO call fails (should not happen, but a
 * closed DO or a platform hiccup must not take the request down) fall back to a
 * direct fetch instead of failing the whole chat request.
 */
export async function egressFetchWithFallback(
  env: EnvBindings | undefined,
  providerId: string,
  targetUrl: string,
  init: RequestInit,
  directFetch: typeof fetch = fetch,
  setting?: EgressSetting,
): Promise<{ response: Response; egress: EgressPath }> {
  try {
    return await egressFetch(env, providerId, targetUrl, init, directFetch, setting);
  } catch (err) {
    if (!env?.EGRESS && !env?.ctx?.exports?.EgressDO) throw err;
    const detail = redactSecrets(err instanceof Error ? err.message : String(err));
    console.error(`[egress] ${providerId} Durable Object failed, falling back to direct: ${detail}`);
    return { response: await directFetch(targetUrl, init), egress: "direct" };
  }
}

/**
 * Durable Object: zero-overhead pass-through.
 *
 * `fetch(req)` forwards the incoming request (URL, method, headers and the
 * body stream) and returns the upstream Response directly. Nothing is read,
 * parsed, buffered or re-encoded, so a streamed SSE answer or a large upload
 * costs the DO no CPU beyond the platform's own stream plumbing.
 */
export class EgressDO implements DurableObject {
  constructor(_state: DurableObjectState, _env: unknown) {}

  async fetch(request: Request): Promise<Response> {
    const check = validateSafeOutboundUrl(request.url, { allowHttp: true });
    if (!check.ok) {
      return Response.json(
        {
          error: {
            message: `Egress blocked unsafe target URL: ${check.reason}`,
            type: "forbidden",
            code: "unsafe_egress_url",
          },
        },
        { status: 403 },
      );
    }
    // The Worker addresses the target by absolute URL; forward verbatim.
    return fetch(request);
  }
}
