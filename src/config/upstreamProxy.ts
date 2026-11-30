/**
 * Upstream egress proxy helpers.
 *
 * Cloudflare Workers terminate outbound connections themselves, so they cannot
 * dial an HTTP/SOCKS proxy directly. Instead a proxy is expressed as a relay
 * URL that receives the real upstream URL and forwards the request from its own
 * egress IP (useful for providers that geo-block Cloudflare colos, e.g. Google
 * AI Studio's "User location is not supported for the API use").
 *
 * Supported relay shapes:
 *   - Template:  https://relay.example.com/?url={url}
 *                `{url}` is replaced with the URL-encoded upstream URL.
 *   - Prefix:    https://relay.example.com
 *                becomes https://relay.example.com/https://upstream.host/path
 *
 * An empty proxy leaves the request untouched.
 */

/** Placeholder-based relay template, e.g. `https://relay.example.com/?url={url}`. */
const TEMPLATE_PLACEHOLDER = /\{url(_raw)?\}/g;

export function hasUpstreamProxy(proxyUrl?: string | null): boolean {
  return Boolean((proxyUrl || "").trim());
}

export function buildProxiedUrl(
  targetUrl: string,
  proxyUrl?: string | null,
): string {
  const template = (proxyUrl || "").trim();
  if (!template) return targetUrl;

  if (template.includes("{url}") || template.includes("{url_raw}")) {
    return template.replace(
      TEMPLATE_PLACEHOLDER,
      (_match, raw: string | undefined) =>
        raw ? targetUrl : encodeURIComponent(targetUrl),
    );
  }

  return `${template.replace(/\/+$/, "")}/${targetUrl}`;
}

/**
 * Validates an admin-entered relay URL. Empty means "no proxy" and is valid.
 * Template relays must be a valid URL once the placeholder is substituted.
 */
export function isValidProxyUrl(proxyUrl?: string | null): boolean {
  const value = (proxyUrl || "").trim();
  if (!value) return true;

  const candidate = value.includes("{url}")
    ? value.replace(TEMPLATE_PLACEHOLDER, "https%3A%2F%2Fexample.com")
    : value;
  try {
    const url = new URL(candidate);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/** `fetch` variant that transparently routes through the configured relay. */
export function proxiedFetch(
  targetUrl: string,
  init?: RequestInit,
  proxyUrl?: string | null,
): Promise<Response> {
  return fetch(buildProxiedUrl(targetUrl, proxyUrl), init);
}

/**
 * Providers whose adapters do not route through `proxiedFetch` (native SDKs,
 * SigV4 signing, event-stream framing, OAuth-only flows). The dashboard hides
 * the proxy field for these so the setting is never a silent no-op.
 */
const PROXY_UNSUPPORTED_PROVIDERS = new Set([
  "cloudflare-ai",
  "antigravity",
  "kiro",
  "bedrock",
  "bedrock-xai",
  "vertex",
  "vertex-partner",
  "ollama",
  "gemini-cli",
  "github",
  "commandcode",
  "trae",
  "zed",
]);

const PROXY_UNSUPPORTED_PROTOCOLS = new Set([
  "bedrock",
  "bedrock-xai",
  "vertex",
  "vertex-partner",
  "kiro",
  "ollama",
  "gemini-cli",
]);

export function supportsUpstreamProxy(
  providerId: string,
  protocol?: string,
): boolean {
  if (PROXY_UNSUPPORTED_PROVIDERS.has(providerId)) return false;
  if (protocol && PROXY_UNSUPPORTED_PROTOCOLS.has(protocol)) return false;
  return true;
}
