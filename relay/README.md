# Egress relay

Small forward relay for Cloudflare Workers. It does two jobs:

1. **Geo relay** — send requests from the relay's IP for providers that reject
   Cloudflare egress (the usual case is Google AI Studio):
   `Gemini Error (400): {"error":{"message":"User location is not supported for the API use."}}`
2. **Proxy dialer** — dial an **HTTP, HTTPS, SOCKS5 or SOCKS5H** upstream proxy
   (residential VPS, datacenter proxy, ...) so the provider sees the proxy's IP.

Cloudflare Workers cannot dial HTTP/SOCKS proxies themselves, which is why this
relay exists: the worker sends `x-relay-proxy` (base64url proxy URL) and the
relay performs the CONNECT/SOCKS5 handshake, then streams the response back.
The relay must run in a region the provider accepts (Singapore, US, EU, ... —
not Hong Kong/China for Gemini).

## Proxy Pools in the dashboard

**Providers → Proxy Pools** is the main screen:

- **Deploy Relay** → copy the Node/Docker relay URL.
- **Add Proxy Pool** / **Batch Import** → one proxy URL per line:
  ```text
  http://user:password@203.0.113.10:8080, HTTP pool
  https://user:password@203.0.113.10:8443
  socks5://user:password@203.0.113.10:1080
  socks5h://user:password@203.0.113.10:1080, Residential VPS
  ```
  Use `socks5h://` to let the proxy resolve DNS (recommended for geo-targeted
  residential proxies). Credentials are masked in the dashboard and API.
- **Test** on a pool entry probes `https://api.ipify.org` through the proxy and
  shows the egress IP and latency.
- **Providers → <provider> → Endpoint → Proxy Pool Assignment** assigns a pool
  and a rotation strategy (`round-robin`, `random`, or first enabled only).
- **Edit connection** on any API key overrides the provider setting
  (`Inherit` / `None — direct` / a specific pool).
- Proxies are **off by default**: with no assignment every provider keeps using
  direct (or its own v1 Egress Proxy URL).

Order of precedence for a request:

1. connection override (`none` forces direct, a pool id beats the provider),
2. provider assignment,
3. direct.

Assigning a pool requires a relay URL: **Providers → Proxy Pools → Proxy Relay**.

## Option A — Node relay on a VPS (recommended)

Requires Node.js 18+. No npm dependencies.

```bash
# on the VPS
RELAY_TOKEN="$(openssl rand -hex 24)" \
ALLOWED_HOSTS="generativelanguage.googleapis.com,api.openai.com,api.groq.com,*" \
node server.mjs
```

With Docker:

```bash
docker build -t edgerouter-relay ./relay
docker run -d --restart unless-stopped -p 8787:8787 \
  -e RELAY_TOKEN="$(openssl rand -hex 24)" \
  -e ALLOWED_HOSTS="generativelanguage.googleapis.com,api.openai.com" \
  --name edgerouter-relay edgerouter-relay
```

Put it behind HTTPS (Caddy, nginx, Cloudflare Tunnel, Fly.io, Railway, Render...)
so the gateway can reach it over TLS. If `RELAY_TOKEN` is set, include it in the
relay URL (the gateway cannot add custom relay headers):

```
https://relay.example.com/?token=<RELAY_TOKEN>&url={url}
```

Quick check:

```bash
curl -s "https://relay.example.com/healthz"
# direct egress
curl -s -H "x-relay-token: $RELAY_TOKEN" "https://relay.example.com/?url=$(python3 -c 'import urllib.parse;print(urllib.parse.quote("https://api.ipify.org?format=json"))')"
# through a SOCKS5 proxy (base64url of the proxy URL)
curl -s -X POST "https://relay.example.com/probe?token=$RELAY_TOKEN" \
  -H "x-relay-proxy: $(printf 'socks5h://user:password@203.0.113.10:1080' | base64 | tr '+/' '-_' | tr -d '=')"
```

Run the bundled smoke test (local CONNECT + SOCKS5 proxies, no external
dependencies besides internet access):

```bash
node relay/test-server.mjs
```

### Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `8787` | Listen port. |
| `RELAY_TOKEN` | _(empty)_ | Shared secret. When set, requests must send `x-relay-token` or `?token=`. Strongly recommended — otherwise the relay is an open proxy. |
| `ALLOWED_HOSTS` | `generativelanguage.googleapis.com` | Comma-separated upstream allowlist. Wildcards allowed: `*.googleapis.com`. |
| `MAX_BODY_BYTES` | `33554432` | Reject request bodies larger than this. |
| `RELAY_TIMEOUT_MS` | `600000` | Upstream request timeout (streams included). |
| `PROBE_URL` | `https://api.ipify.org?format=json` | Target used by `POST /probe`. |

### Endpoints

| Endpoint | Purpose |
| --- | --- |
| `GET /?url=<encoded>` or `GET /https://host/path` | Relay a request (template / prefix form). |
| `POST /probe` | Measure egress IP + latency. Optional `x-relay-proxy` header to probe a proxy. |
| `GET /healthz` | Health check. |

## Option B — Cloudflare Worker with Smart Placement (experimental)

Works when a Cloudflare account is all you have, but Smart Placement is a
best-effort optimisation and **the Worker cannot dial HTTP/SOCKS proxies** —
pools require Option A. If the location error persists, use Option A.

```bash
cd relay/cloudflare
npx wrangler secret put RELAY_TOKEN
npx wrangler deploy
```

Then use `https://edgerouter-egress-relay.<account>.workers.dev/?url={url}`.
Set `ALLOWED_HOSTS` in `wrangler.toml` if you need more than Gemini.

## Flow

```
client → EdgeRouter Worker → relay (allowed region)
                              └→ upstream proxy (HTTP CONNECT / SOCKS5)
                                   └→ provider API
```

Request/response bodies are streamed, so SSE streaming is preserved end to end.
The relay forwards method, query string, body, `Authorization` and other
non-hop-by-hop headers, strips client IP/geo headers (`x-forwarded-for`,
`cf-connecting-ip`, `cf-ipcountry`, ...), and never lets callers reach hosts
outside `ALLOWED_HOSTS`. Tunneled TLS connections use the target hostname for
SNI/verification; the proxy URL and its credentials are never logged.
