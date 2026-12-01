/**
 * Ultra-light Gemini egress Worker.
 *
 * It exists only to pin outbound traffic to a US region (see `[placement]` in
 * wrangler.toml), avoiding Google's "User location is not supported" error from
 * Hong Kong colos. All request methods, headers and streamed bodies pass through
 * unchanged; the upstream response stream is returned as-is.
 */

const ORIGIN = "https://generativelanguage.googleapis.com";
const COMPAT_BASE = "/v1beta/openai";

export default {
  async fetch(request: Request): Promise<Response> {
    const incoming = new URL(request.url);
    const path = incoming.pathname === "/" ? COMPAT_BASE : incoming.pathname;
    const target =
      ORIGIN + (path.startsWith("/v1beta/") ? path : COMPAT_BASE + path) + incoming.search;
    return fetch(new Request(target, request));
  },
};
