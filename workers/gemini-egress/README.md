# gemini-egress

Tiny pass-through Worker used as a **Cloudflare Service Binding** for Gemini
traffic. Its only job is to run in a US region (`[placement]`) so outbound
requests to `generativelanguage.googleapis.com` do not come from a Hong Kong
colo, which Google rejects with:

`FAILED_PRECONDITION: User location is not supported for the API use`

## Deploy order

Deploy the egress Worker first, then the router:

```bash
# 1) from edge-router/
npx wrangler deploy -c workers/gemini-egress/wrangler.toml

# 2) from edge-router/
npx wrangler deploy
```

Equivalent from inside the Worker directory:

```bash
cd workers/gemini-egress && npx wrangler deploy
cd ../.. && npx wrangler deploy
```

`edge-router/wrangler.toml` binds it as `GEMINI_EGRESS`:

```toml
[[services]]
binding = "GEMINI_EGRESS"
service = "gemini-egress"
```

If the account/plan rejects the explicit `region` hint in `wrangler.toml`,
replace the `[placement]` block with:

```toml
[placement]
mode = "smart"
```

Smart Placement is best-effort and may still choose an APAC colo.

## Verify egress placement

Send a Gemini request through `edge-router` and inspect the response headers:

```bash
curl -si https://<edge-router-host>/v1/chat/completions \
  -H "Authorization: Bearer $AUTH_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"model":"gemini/gemini-2.5-flash","messages":[{"role":"user","content":"hi"}]}' \
  | grep -i '^cf-placement:'
```

When Cloudflare placement is active, `cf-placement` reports the colo used by
the Worker (for example `remote-IAD` or `remote-EWR`). A US colo confirms the
egress path; `HKG` means the Worker still ran in Hong Kong and Smart Placement
did not move it.

If the header is not present in your environment, run `npx wrangler tail
gemini-egress` and temporarily log `request.cf.colo` from the Worker, or repeat
the `curl` above until placement has warmed up.
