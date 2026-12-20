// OAuth route handlers for Antigravity (Google Cloud Code Assist) and unified OAuth providers.

import type { Hono } from "hono";
import { getAntigravityOAuthCredentials } from "@/admin/store";
import { resolveAntigravityEgress } from "@/config/antigravityEgress";
import {
  discoverCompanionProject,
  exchangeAntigravityCode,
  fetchGoogleUserEmail,
  getAntigravityAuthUrl,
  parseAntigravityCredential,
  refreshAntigravityToken,
  upsertAntigravityAccount,
} from "@/oauth/antigravity";
import {
  exchangeProviderOAuth,
  pollProviderOAuth,
  startProviderOAuth,
} from "@/oauth/providers";
import type { EnvBindings } from "@/types/provider";

const AGY_CALLBACK_URI = "http://127.0.0.1:443/callback";
const OAUTH_STATE_TTL_SEC = 600;

async function issueOAuthState(env: EnvBindings): Promise<string> {
  const state = crypto.randomUUID();
  if (env.OMNI_KEYS) {
    await env.OMNI_KEYS.put(`oauth_state:${state}`, "1", { expirationTtl: OAUTH_STATE_TTL_SEC });
  }
  return state;
}

function renderConnectedPage(email: string | undefined, projectId: string | undefined): string {
  const acctLine = email ? `Account: <b style="color:#ededed">${email}</b> · ` : "";
  return `<!DOCTYPE html><html><body style="font-family:Inter,system-ui,sans-serif;background:#1a1a1a;color:#ededed;padding:2.5rem;text-align:center">
  <div style="max-width:440px;margin:0 auto;background:#262626;border:1px solid #333;border-radius:14px;padding:2rem">
    <h2 style="color:#22c55e;margin:0 0 0.75rem">Google Account Connected</h2>
    <p style="color:#9ca3af;margin:0 0 1.25rem;font-size:14px">${acctLine}GCP Project: <code>${projectId ?? "auto"}</code></p>
    <a href="/providers/antigravity" style="display:inline-block;background:#E56A4A;color:#fff;text-decoration:none;padding:0.6rem 1.2rem;border-radius:10px;font-weight:600;font-size:14px">Back to Antigravity</a>
  </div>
  <script>try{window.opener&&window.opener.postMessage({type:"antigravity_oauth_success"},"*")}catch(e){}</script>
</body></html>`;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function registerOAuthRoutes(app: Hono<{ Bindings: EnvBindings; Variables: any }>): void {
  app.get("/api/oauth/antigravity/authorize-url", async (c) => {
    const { clientId } = await getAntigravityOAuthCredentials(c.env);
    const state = await issueOAuthState(c.env);
    const authUrl = getAntigravityAuthUrl(AGY_CALLBACK_URI, state, clientId);
    return c.json({ ok: true, authUrl, state, redirectUri: AGY_CALLBACK_URI });
  });

  app.get("/api/oauth/antigravity/authorize", async (c) => {
    const { clientId } = await getAntigravityOAuthCredentials(c.env);
    const state = await issueOAuthState(c.env);
    return c.redirect(getAntigravityAuthUrl(AGY_CALLBACK_URI, state, clientId));
  });

  app.get("/api/oauth/antigravity/callback", async (c) => {
    const code = c.req.query("code");
    const state = c.req.query("state");
    if (!code) return c.text("Authorization code not provided by Google.", 400);

    if (c.env.OMNI_KEYS) {
      if (!state) return c.text("Missing state parameter — possible CSRF attempt.", 400);
      const valid = await c.env.OMNI_KEYS.get(`oauth_state:${state}`);
      if (!valid) return c.text("Invalid or expired state. Please restart the OAuth flow.", 400);
      await c.env.OMNI_KEYS.delete(`oauth_state:${state}`);
    } else {
      return c.text(
        "OMNI_KEYS KV namespace is not configured — cannot persist OAuth tokens.",
        503,
      );
    }

    try {
      const { clientId, clientSecret } = await getAntigravityOAuthCredentials(c.env);
      const egress = resolveAntigravityEgress(c.env);
      const tokens = await exchangeAntigravityCode(
        code,
        AGY_CALLBACK_URI,
        clientId,
        clientSecret,
        egress,
      );
      await upsertAntigravityAccount(c.env, {
        refreshToken: tokens.refresh_token,
        projectId: tokens.project_id || "",
        email: tokens.email || "",
      });
      return c.html(renderConnectedPage(tokens.email, tokens.project_id));
    } catch (err: unknown) {
      return c.text(
        `Token exchange error: ${err instanceof Error ? err.message : String(err)}`,
        500,
      );
    }
  });

  app.post("/api/oauth/antigravity/import", async (c) => {
    const body = (await c.req.json()) as { token?: string };
    const raw = (body.token || "").trim();
    if (!raw) return c.json({ ok: false, error: "Empty token" }, 400);

    if (raw.includes("code=") || raw.startsWith("http")) {
      try {
        const parsedUrl = new URL(raw.startsWith("http") ? raw : `http://dummy?${raw}`);
        const code = parsedUrl.searchParams.get("code") || raw;
        const state = parsedUrl.searchParams.get("state");
        if (state && c.env.OMNI_KEYS) {
          await c.env.OMNI_KEYS.delete(`oauth_state:${state}`).catch(() => {});
        }
        const { clientId, clientSecret } = await getAntigravityOAuthCredentials(c.env);
        const egress = resolveAntigravityEgress(c.env);
        const tokens = await exchangeAntigravityCode(
          code,
          AGY_CALLBACK_URI,
          clientId,
          clientSecret,
          egress,
        );
        await upsertAntigravityAccount(c.env, {
          refreshToken: tokens.refresh_token,
          projectId: tokens.project_id || "",
          email: tokens.email || "",
        });
        return c.json({
          ok: true,
          message: `Authenticated successfully!${tokens.email ? ` Account: ${tokens.email} ·` : ""} Project: ${tokens.project_id || "auto"}`,
        });
      } catch (err: unknown) {
        return c.json(
          {
            ok: false,
            error: `Code exchange failed: ${err instanceof Error ? err.message : String(err)}`,
          },
          400,
        );
      }
    }

    const parsed = parseAntigravityCredential(raw);
    if (!parsed.refreshToken) {
      return c.json({ ok: false, error: "Missing or invalid refresh_token" }, 400);
    }

    let projectId = parsed.projectId;
    let email = parsed.email;
    try {
      const { clientId, clientSecret } = await getAntigravityOAuthCredentials(c.env);
      const egress = resolveAntigravityEgress(c.env);
      const renewed = await refreshAntigravityToken(
        parsed.refreshToken,
        clientId,
        clientSecret,
        egress,
      );
      if (!projectId) {
        projectId = await discoverCompanionProject(renewed.access_token, egress).catch(() => "");
      }
      if (!email) {
        email = await fetchGoogleUserEmail(renewed.access_token, egress).catch(() => "");
      }
    } catch (err: unknown) {
      return c.json(
        {
          ok: false,
          error: `Invalid or rejected refresh token: ${err instanceof Error ? err.message : String(err)}`,
        },
        400,
      );
    }

    await upsertAntigravityAccount(c.env, {
      refreshToken: parsed.refreshToken,
      projectId,
      email,
    });
    return c.json({
      ok: true,
      message: `Antigravity credentials validated and saved.${email ? ` Account: ${email} ·` : ""} Project: ${projectId}`,
    });
  });

  app.post("/api/oauth/:provider/start", async (c) => {
    try {
      const provider = c.req.param("provider");
      const body = (await c.req.json().catch(() => ({}))) as {
        region?: string;
        startUrl?: string;
        authMethod?: string;
      };
      return c.json(await startProviderOAuth(c.env, provider, body));
    } catch (err: unknown) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post("/api/oauth/:provider/exchange", async (c) => {
    try {
      const provider = c.req.param("provider");
      const body = (await c.req.json().catch(() => ({}))) as {
        callbackUrl?: string;
        token?: string;
        code?: string;
        state?: string;
      };
      const input = body.callbackUrl || body.token || body.code || "";
      return c.json(await exchangeProviderOAuth(c.env, provider, input, body.state));
    } catch (err: unknown) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post("/api/oauth/:provider/poll", async (c) => {
    try {
      const provider = c.req.param("provider");
      const body = (await c.req.json().catch(() => ({}))) as { deviceCode?: string };
      if (!body.deviceCode) {
        return c.json({ ok: false, error: "deviceCode is required" }, 400);
      }
      return c.json(await pollProviderOAuth(c.env, provider, body.deviceCode));
    } catch (err: unknown) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });
}
