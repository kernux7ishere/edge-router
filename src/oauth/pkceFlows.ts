import crypto from "node:crypto";
import type { EnvBindings } from "@/types/provider";
import { appendProviderCredentials, getAntigravityOAuthCredentials } from "@/admin/store";
import {
  discoverCompanionProject,
  exchangeAntigravityCode,
  fetchGoogleUserEmail,
  getAntigravityAuthUrl,
  refreshAntigravityToken,
  upsertAntigravityAccount,
} from "./antigravity";
import { OAUTH_PROVIDER_META, saveOAuthSession } from "./config";

export interface StartPkceResult {
  ok: true;
  flowType: "pkce" | "callback";
  authUrl: string;
  state: string;
  redirectUri: string;
  instructions?: string;
}

export interface ExchangeResult {
  ok: true;
  message: string;
  email?: string;
}

function parseCallbackInput(raw: string): { code?: string; state?: string; params: URLSearchParams; raw: string } {
  const trimmed = raw.trim();
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    const u = new URL(trimmed);
    return {
      code: u.searchParams.get("code") || undefined,
      state: u.searchParams.get("state") || undefined,
      params: u.searchParams,
      raw: trimmed,
    };
  }
  if (trimmed.includes("=") && (trimmed.includes("&") || trimmed.includes("?"))) {
    const q = trimmed.includes("?") ? trimmed.slice(trimmed.indexOf("?") + 1) : trimmed;
    const params = new URLSearchParams(q);
    return {
      code: params.get("code") || undefined,
      state: params.get("state") || undefined,
      params,
      raw: trimmed,
    };
  }
  return { code: trimmed, params: new URLSearchParams(), raw: trimmed };
}

export async function startPkceOrCallbackOAuth(
  env: EnvBindings,
  providerId: string
): Promise<StartPkceResult> {
  const meta = OAUTH_PROVIDER_META[providerId];
  if (!meta) throw new Error(`Unsupported OAuth provider: ${providerId}`);

  const state = crypto.randomUUID();

  if (providerId === "antigravity") {
    const { clientId } = await getAntigravityOAuthCredentials(env);
    const redirectUri = meta.redirectUri!;
    if (env.OMNI_KEYS) {
      await env.OMNI_KEYS.put(`oauth_state:${state}`, "1", { expirationTtl: 600 }).catch(() => {});
    }
    await saveOAuthSession(env, `${providerId}:${state}`, {
      provider: providerId,
      flowType: "callback",
      state,
      redirectUri,
      createdAt: Date.now(),
    });
    return {
      ok: true,
      flowType: "callback",
      authUrl: getAntigravityAuthUrl(redirectUri, state, clientId),
      state,
      redirectUri,
    };
  }
  throw new Error(`Provider ${providerId} uses device_code flow`);
}

export async function exchangePkceOrCallbackOAuth(
  env: EnvBindings,
  providerId: string,
  input: string,
  _state?: string
): Promise<ExchangeResult> {
  const trimmed = (input || "").trim();
  if (!trimmed) throw new Error("Callback URL or token is required");

  // Direct JSON credential import for any OAuth provider
  if (trimmed.startsWith("{")) {
    const parsed = JSON.parse(trimmed);
    if (providerId === "antigravity") {
      const rt = parsed.refresh_token || parsed.token || "";
      if (!rt) throw new Error("Missing refresh_token in JSON");
      const { clientId, clientSecret } = await getAntigravityOAuthCredentials(env);
      const renewed = await refreshAntigravityToken(rt, clientId, clientSecret);
      const projectId = parsed.project_id || (await discoverCompanionProject(renewed.access_token).catch(() => ""));
      const email = parsed.email || (await fetchGoogleUserEmail(renewed.access_token).catch(() => ""));
      await upsertAntigravityAccount(env, { refreshToken: rt, projectId, email });
      return { ok: true, message: `Connected Antigravity${email ? ` (${email})` : ""}`, email };
    }
    const label = parsed.email || parsed.name || `${providerId} OAuth`;
    await appendProviderCredentials(env, providerId, [{ name: label, apiKey: trimmed, enabled: true }]);
    return { ok: true, message: `Imported ${providerId} credential`, email: parsed.email };
  }

  if (providerId === "antigravity") {
    const parsed = parseCallbackInput(trimmed);
    if (parsed.code && (trimmed.includes("code=") || trimmed.startsWith("http"))) {
      const { clientId, clientSecret } = await getAntigravityOAuthCredentials(env);
      const tokens = await exchangeAntigravityCode(parsed.code, "http://127.0.0.1:443/callback", clientId, clientSecret);
      await upsertAntigravityAccount(env, {
        refreshToken: tokens.refresh_token,
        projectId: tokens.project_id || "",
        email: tokens.email || "",
      });
      return { ok: true, message: `Connected Antigravity${tokens.email ? ` (${tokens.email})` : ""}`, email: tokens.email };
    }
    const { clientId, clientSecret } = await getAntigravityOAuthCredentials(env);
    const renewed = await refreshAntigravityToken(trimmed, clientId, clientSecret);
    const projectId = await discoverCompanionProject(renewed.access_token).catch(() => "");
    const email = await fetchGoogleUserEmail(renewed.access_token).catch(() => "");
    await upsertAntigravityAccount(env, { refreshToken: trimmed, projectId, email });
    return { ok: true, message: `Connected Antigravity${email ? ` (${email})` : ""}`, email };
  }

  throw new Error(`Unsupported exchange for ${providerId}`);
}
