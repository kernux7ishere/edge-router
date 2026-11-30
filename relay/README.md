# Egress relay

Small forward relay for providers that reject Cloudflare Worker egress IPs.
The usual case is Google AI Studio:

```
Gemini Error (400): {"error":{"message":"User location is not supported for the API use."}}
```

Cloudflare Workers cannot dial an HTTP/SOCKS proxy, so EdgeRouter supports a
**relay URL** instead: requests are sent to the relay, which forwards them from
its own IP and streams the response back. The relay must run in a region the
provider accepts (Singapore, US, EU, ... — not Hong Kong/China for Gemini).

## Option A — Node relay on a VPS (recommended)

Requires Node.js 18+. No npm dependencies.

```bash
# on the VPS
RELAY_TOKEN="$(openssl rand -hex 24)" ALLOWED_HOSTS="generativelanguage.googleapis.com" node server.mjs
```

With Docker:

```bash
docker build -t edgerouter-relay ./relay
docker run -d --restart unless-stopped -p 8787:8787 \
  -e RELAY_TOKEN="$(openssl rand -hex 24)" \
  -e ALLOWED_HOSTS="generativelanguage.googleapis.com" \
  --name edgerouter-relay edgerouter-relay
```

Put it behind HTTPS (Caddy, nginx, Cloudflare Tunnel, Fly.io, Railway, Render...)
so the gateway can reach it over TLS. If `RELAY_TOKEN` is set, include it in the
proxy URL (the gateway cannot add custom relay headers):

```
https://relay.example.com/?token=<RELAY_TOKEN>&url={url}
```

Quick check:

```bash
curl -s "https://relay.example.com/healthz"
curl -s -X POST "https://relay.example.com/?url=$(python3 -c 'import urllib.parse;print(urllib.parse.quote("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=YOUR_KEY"))')" \
  -H 'content-type: application/json' \
  -d '{"contents":[{"parts":[{"text":"say ok"}]}]}'
```

### Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `8787` | Listen port. |
| `RELAY_TOKEN` | _(empty)_ | Shared secret. When set, requests must send `x-relay-token` or `?token=`. Strongly recommended — otherwise the relay is an open proxy. |
| `ALLOWED_HOSTS` | `generativelanguage.googleapis.com` | Comma-separated upstream allowlist. Wildcards allowed: `*.googleapis.com`. |
| `MAX_BODY_BYTES` | `33554432` | Reject request bodies larger than this. |
| `RELAY_TIMEOUT_MS` | `600000` | Upstream request timeout (streams included). |

## Option B — Cloudflare Worker with Smart Placement (experimental)

Works when a Cloudflare account is all you have, but Smart Placement is a
best-effort optimisation: if the location error persists, use Option A.

```bash
cd relay/cloudflare
npx wrangler secret put RELAY_TOKEN
npx wrangler deploy
```

Then use `https://edgerouter-egress-relay.<account>.workers.dev/?url={url}`.
Set `ALLOWED_HOSTS` in `wrangler.toml` if you need more than Gemini.

## Configure it in EdgeRouter

1. Open **Providers → <provider> → Endpoint**.
2. Fill **Egress Proxy URL** with `https://relay.example.com/?url={url}` and Save.
   - `{url}` is replaced with the URL-encoded upstream URL (recommended).
   - A bare prefix like `https://relay.example.com` also works: the upstream URL
     is appended as a path (`https://relay.example.com/https://host/path`).
3. Click **Check** on the provider's API key, then **Sync Upstream Models**.

Only that provider goes through the relay; every other provider keeps using the
Worker's direct egress. Clear the field (or hit **Clear Proxy**) to go direct again.

## Flow

```
client → EdgeRouter Worker → relay (allowed region) → provider API
                                   ↑ sets x-relay-token
```

Request/response bodies are streamed, so SSE streaming is preserved end to end.
The relay forwards method, query string, body, `Authorization` and other
non-hop-by-hop headers, and never lets callers reach hosts outside
`ALLOWED_HOSTS`.
