# agy-egress

Serverless egress for **Antigravity** (Google Cloud Code Assist).

`edge-router` sends Antigravity requests through the `AGY_EGRESS` service
binding. The proxy URL travels in the `x-agy-proxy` header (base64url), and this
Worker dials it with `cloudflare:sockets`, completes an HTTP `CONNECT` or SOCKS5
handshake, upgrades to TLS, and streams the request/response.

This removes the need for a VPS relay while keeping Google's view of the traffic
on a sticky residential/ISP IP instead of a Cloudflare datacenter IP.

## Supported proxies

| Scheme | Supported | Notes |
| --- | --- | --- |
| `http://` | Yes | `CONNECT` via `Proxy-Authorization: Basic` |
| `socks5://` | Yes | Username/password auth supported |
| `socks5h://` | Yes | Domain is sent to the proxy for remote DNS |
| `https://` | No | Workers cannot nest TLS inside TLS; use `http://` or `socks5://` |

Use **static** residential/ISP proxies, one per Google account, in the same
country as the account. Rotating proxies make account linkage *more* likely.

## Deploy order

```bash
# 1) from edge-router/
npx wrangler deploy -c workers/agy-egress/wrangler.toml

# 2) from edge-router/
npx wrangler deploy
```

`edge-router/wrangler.toml` binds it:

```toml
[[services]]
binding = "AGY_EGRESS"
service = "agy-egress"
```

## Configure proxies

Preferred: assign a **Proxy Pool** to `antigravity` in the dashboard. Because
`AGY_EGRESS` is bound, a relay URL is not required; each account is pinned to a
stable pool entry by credential hash.

Alternative: set a comma/newline-separated list as a Worker secret:

```bash
npx wrangler secret put AGY_PROXY_URLS
# http://user:pass@203.0.113.10:8080
# socks5h://user:pass@203.0.113.20:1080
```

Each credential is assigned to one entry deterministically. Provide at least as
many proxies as accounts.

To refuse direct (Cloudflare IP) egress when no proxy is configured:

```bash
npx wrangler secret put AGY_REQUIRE_PROXY   # value: true
```

## Verify

```bash
curl -si https://<edge-router-host>/v1/chat/completions \
  -H "Authorization: Bearer $AUTH_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"model":"agy/gemini-3.8-flash","messages":[{"role":"user","content":"hi"}]}'
```

Then check the proxy provider's session log, or run
`npx wrangler tail agy-egress` and inspect the target/status. A `502` with
`tunnel failed` usually means the proxy rejected `CONNECT`/SOCKS5 auth or is
not reachable from Cloudflare.
