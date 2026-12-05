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
 * So only geo-restricted providers are detoured, and only into the US:
 *
 *   gemini ──► EgressDO (name "gemini-wnam", locationHint "wnam") ─► upstream
 *   others ──► direct fetch from this Worker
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

import type { EnvBindings } from "@/types/provider";

/** Providers that must not egress from the Worker's colo. */
const GEO_RESTRICTED_PROVIDERS: ReadonlySet<string> = new Set(["gemini"]);

/** DO namespace names are per-target so two targets never share a location. */
function egressDoName(providerId: string, regionHint: string): string {
  return `${providerId}-${regionHint}`;
}

/** Horizontal diagnostic header set on every upstream response. */
export const EGRESS_HEADER = "X-EdgeRouter-Egress";
export const EGRESS_LOCATION_HEADER = "X-EdgeRouter-Egress-Location";

/** Location hint used for the geo-restricted provider (US West). */
export const GEO_EGRESS_LOCATION = "wnam";

/**
 * Send `request` to `targetUrl` through the funnel that is correct for
 * `providerId`.
 *
 * - geo-restricted provider + EGRESS binding (or the Cloudflare `ctx.exports`
 *   entrypoint, which works in local dev and Wrangler versions where the DO
 *   binding is not surfaced on `env`) → Durable Object pinned to `wnam`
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
): Promise<{ response: Response; egress: "do-wnam" | "direct" }> {
  const egress = env?.EGRESS ?? env?.ctx?.exports?.EgressDO;
  if (GEO_RESTRICTED_PROVIDERS.has(providerId) && egress) {
    const stub = egress.getByName(egressDoName(providerId, GEO_EGRESS_LOCATION), {
      locationHint: GEO_EGRESS_LOCATION,
    });
    return { response: await stub.fetch(targetUrl, init), egress: "do-wnam" };
  }
  return { response: await directFetch(targetUrl, init), egress: "direct" };
}

/** Adds the diagnostic headers to a response without touching its body. */
export function tagEgressHeaders(
  response: Response,
  egress: "do-wnam" | "direct",
  providerId?: string,
): Response {
  // A 101/204 response has no body; re-wrapping it is still safe.
  const headers = new Headers(response.headers);
  headers.set(EGRESS_HEADER, egress);
  if (egress === "do-wnam") headers.set(EGRESS_LOCATION_HEADER, GEO_EGRESS_LOCATION);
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
): Promise<{ response: Response; egress: "do-wnam" | "direct" }> {
  try {
    return await egressFetch(env, providerId, targetUrl, init, directFetch);
  } catch (err) {
    if (!env?.EGRESS && !env?.ctx?.exports?.EgressDO) throw err;
    console.error(`[egress] ${providerId} Durable Object failed, falling back to direct:`, err);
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
    // The Worker addresses the target by absolute URL; forward verbatim.
    return fetch(request);
  }
}
