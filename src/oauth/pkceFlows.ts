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
import {
  OAUTH_PROVIDER_META,
  base64Url,
  decodeCodexAccountId,
  decodeJwtEmail,
  deleteOAuthSession,
  generatePkcePair,
  loadOAuthSession,
  saveOAuthSession,
} from "./config";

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

  if (providerId === "claude") {
    const { codeVerifier, codeChallenge } = await generatePkcePair(32);
    const redirectUri = meta.redirectUri!;
    const params = new URLSearchParams({
      code: "true",
      client_id: meta.clientId!,
      response_type: "code",
      redirect_uri: redirectUri,
      scope: meta.scope!,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      state,
    });
    await saveOAuthSession(env, `${providerId}:${state}`, {
      provider: providerId,
      flowType: "pkce",
      state,
      codeVerifier,
      redirectUri,
      createdAt: Date.now(),
    });
    return {
      ok: true,
      flowType: "pkce",
      authUrl: `${meta.authorizeUrl}?${params.toString()}`,
      state,
      redirectUri,
      instructions: "Authorize in browser, then paste the code#state or full callback URL.",
    };
  }

  if (providerId === "codex") {
    const { codeVerifier, codeChallenge } = await generatePkcePair(32);
    const redirectUri = meta.redirectUri!;
    const params = new URLSearchParams({
      response_type: "code",
      client_id: meta.clientId!,
      redirect_uri: redirectUri,
      scope: meta.scope!,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      id_token_add_organizations: "true",
      codex_cli_simplified_flow: "true",
      originator: "codex_cli_rs",
      state,
    });
    await saveOAuthSession(env, `${providerId}:${state}`, {
      provider: providerId,
      flowType: "pkce",
      state,
      codeVerifier,
      redirectUri,
      createdAt: Date.now(),
    });
    return {
      ok: true,
      flowType: "pkce",
      authUrl: `${meta.authorizeUrl}?${params.toString()}`,
      state,
      redirectUri,
    };
  }

  if (providerId === "gemini-cli") {
    const redirectUri = meta.redirectUri!;
    const params = new URLSearchParams({
      client_id: meta.clientId!,
      response_type: "code",
      redirect_uri: redirectUri,
      scope: meta.scope!,
      state,
      access_type: "offline",
      prompt: "consent",
    });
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
      authUrl: `${meta.authorizeUrl}?${params.toString()}`,
      state,
      redirectUri,
    };
  }

  if (providerId === "cline" || providerId === "clinepass") {
    const redirectUri = meta.redirectUri!;
    const params = new URLSearchParams({
      client_type: "extension",
      callback_url: redirectUri,
      redirect_uri: redirectUri,
    });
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
      authUrl: `${meta.authorizeUrl}?${params.toString()}`,
      state,
      redirectUri,
    };
  }

  if (providerId === "xai") {
    const { codeVerifier, codeChallenge } = await generatePkcePair(64);
    const redirectUri = meta.redirectUri!;
    let authorizeUrl = meta.authorizeUrl!;
    let tokenUrl = meta.tokenUrl!;
    try {
      const disc = await fetch("https://auth.x.ai/.well-known/openid-configuration");
      if (disc.ok) {
        const d = (await disc.json()) as any;
        if (typeof d.authorization_endpoint === "string" && d.authorization_endpoint.startsWith("https://")) {
          authorizeUrl = d.authorization_endpoint;
        }
        if (typeof d.token_endpoint === "string" && d.token_endpoint.startsWith("https://")) {
          tokenUrl = d.token_endpoint;
        }
      }
    } catch {}
    const nonce = crypto.randomBytes(16).toString("hex");
    const params = new URLSearchParams({
      response_type: "code",
      client_id: meta.clientId!,
      redirect_uri: redirectUri,
      scope: meta.scope!,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      state,
      nonce,
      plan: "generic",
      referrer: "cli-proxy-api",
    });
    await saveOAuthSession(env, `${providerId}:${state}`, {
      provider: providerId,
      flowType: "pkce",
      state,
      codeVerifier,
      redirectUri,
      extra: { tokenUrl },
      createdAt: Date.now(),
    });
    return {
      ok: true,
      flowType: "pkce",
      authUrl: `${authorizeUrl}?${params.toString()}`,
      state,
      redirectUri,
    };
  }

  if (providerId === "kimchi") {
    const redirectUri = meta.redirectUri!;
    const params = new URLSearchParams({ callback: redirectUri, state });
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
      authUrl: `${meta.authorizeUrl}?${params.toString()}`,
      state,
      redirectUri,
    };
  }

  if (providerId === "xiaomi-mimo") {
    const { publicKey, privateKey } = crypto.generateKeyPairSync("x25519");
    const pubB64 = publicKey.export({ format: "der", type: "spki" }).toString("base64");
    const privB64 = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
    const redirectUri = meta.redirectUri!;
    const params = new URLSearchParams({
      pk: pubB64,
      redirect_uri: redirectUri,
      kn: "mimocode",
      key_name: `edgerouter-${state.slice(0, 8)}`,
    });
    await saveOAuthSession(env, `${providerId}:${state}`, {
      provider: providerId,
      flowType: "callback",
      state,
      redirectUri,
      extra: { privateKeyDerB64: privB64 },
      createdAt: Date.now(),
    });
    return {
      ok: true,
      flowType: "callback",
      authUrl: `${meta.authorizeUrl}?${params.toString()}`,
      state,
      redirectUri,
    };
  }

  if (providerId === "trae") {
    const loginTraceId = crypto.randomUUID();
    const machineId = crypto.randomUUID();
    const redirectUri = meta.redirectUri!;
    let loginHost = "https://www.trae.ai";
    for (const url of [
      "https://api.marscode.com/cloudide/api/v3/trae/GetLoginGuidance",
      "https://api.trae.ai/cloudide/api/v3/trae/GetLoginGuidance",
    ]) {
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json", "User-Agent": "Trae/1.0.0" },
          body: JSON.stringify({ loginTraceID: loginTraceId, login_trace_id: loginTraceId }),
        });
        if (res.ok) {
          const d = (await res.json()) as any;
          const host = d?.Result?.LoginHost || d?.Result?.loginHost || d?.data?.loginHost;
          if (host) {
            loginHost = host.startsWith("http") ? host : `https://${host}`;
            break;
          }
        }
      } catch {}
    }
    const u = new URL(loginHost);
    u.pathname = "/authorization";
    u.search = new URLSearchParams({
      login_version: "1",
      auth_from: "trae",
      login_channel: "native_ide",
      plugin_version: "local",
      auth_type: "local",
      client_id: meta.clientId!,
      redirect: "0",
      login_trace_id: loginTraceId,
      auth_callback_url: redirectUri,
      machine_id: machineId,
      device_id: "0",
      x_device_id: "0",
      x_machine_id: machineId,
      x_app_version: "3.5.54",
      x_app_type: "stable",
    }).toString();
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
      authUrl: u.toString(),
      state,
      redirectUri,
    };
  }

  if (providerId === "zed") {
    const subtle = (globalThis as any).crypto.subtle;
    const keyPair = await subtle.generateKey(
      {
        name: "RSA-OAEP",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["encrypt", "decrypt"]
    );
    const spki = new Uint8Array(await subtle.exportKey("spki", keyPair.publicKey));
    const pkcs8 = new Uint8Array(await subtle.exportKey("pkcs8", keyPair.privateKey));
    // Strip 24-byte RSA SPKI header to obtain PKCS#1 DER public key expected by zed.dev
    const pkcs1 = spki.length > 24 && spki[0] === 0x30 ? spki.slice(24) : spki;
    const pubStr = base64Url(pkcs1);
    const systemId = crypto.randomUUID();
    const u = new URL("https://zed.dev/native_app_signin");
    u.searchParams.set("native_app_port", "58443");
    u.searchParams.set("native_app_public_key", pubStr);
    u.searchParams.set("system_id", systemId);
    await saveOAuthSession(env, `${providerId}:${state}`, {
      provider: providerId,
      flowType: "callback",
      state,
      redirectUri: meta.redirectUri!,
      extra: { pkcs8B64: Buffer.from(pkcs8).toString("base64"), systemId },
      createdAt: Date.now(),
    });
    return {
      ok: true,
      flowType: "callback",
      authUrl: u.toString(),
      state,
      redirectUri: meta.redirectUri!,
    };
  }

  throw new Error(`Provider ${providerId} uses device_code flow`);
}

export async function exchangePkceOrCallbackOAuth(
  env: EnvBindings,
  providerId: string,
  input: string,
  state?: string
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

  const parsed = parseCallbackInput(trimmed);
  const effectiveState = state || parsed.state || "";
  const session = effectiveState ? await loadOAuthSession(env, `${providerId}:${effectiveState}`) : null;
  const meta = OAUTH_PROVIDER_META[providerId];

  if (providerId === "claude") {
    if (!session?.codeVerifier) throw new Error("OAuth session expired — restart the flow");
    let authCode = parsed.code || trimmed;
    let codeState = effectiveState;
    if (authCode.includes("#")) {
      const [c, s] = authCode.split("#");
      authCode = c;
      if (s) codeState = s;
    }
    const res = await fetch(meta.tokenUrl!, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        code: authCode,
        state: codeState,
        grant_type: "authorization_code",
        client_id: meta.clientId,
        redirect_uri: session.redirectUri || meta.redirectUri,
        code_verifier: session.codeVerifier,
      }),
    });
    if (!res.ok) throw new Error(`Claude token exchange failed: ${await res.text()}`);
    const tok = (await res.json()) as any;
    await deleteOAuthSession(env, `${providerId}:${effectiveState}`);
    const cred = {
      accessToken: tok.access_token,
      refreshToken: tok.refresh_token,
      expiresAt: Date.now() + (tok.expires_in || 3600) * 1000,
    };
    await appendProviderCredentials(env, providerId, [{ name: "Claude OAuth", apiKey: JSON.stringify(cred), enabled: true }]);
    return { ok: true, message: "Claude Code connected successfully." };
  }

  if (providerId === "codex") {
    if (!session?.codeVerifier) throw new Error("OAuth session expired — restart the flow");
    const code = parsed.code || trimmed;
    const res = await fetch(meta.tokenUrl!, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: meta.clientId!,
        code,
        redirect_uri: session.redirectUri || meta.redirectUri!,
        code_verifier: session.codeVerifier,
      }),
    });
    if (!res.ok) throw new Error(`Codex token exchange failed: ${await res.text()}`);
    const tok = (await res.json()) as any;
    await deleteOAuthSession(env, `${providerId}:${effectiveState}`);
    const email = decodeJwtEmail(tok.id_token) || decodeJwtEmail(tok.access_token);
    const chatgptAccountId = decodeCodexAccountId(tok.id_token, tok.access_token);
    const cred = {
      accessToken: tok.access_token,
      refreshToken: tok.refresh_token,
      expiresAt: Date.now() + (tok.expires_in || 3600) * 1000,
      email,
      chatgptAccountId,
    };
    await appendProviderCredentials(env, providerId, [
      { name: email || "Codex OAuth", apiKey: JSON.stringify(cred), enabled: true },
    ]);
    return { ok: true, message: `Codex connected${email ? ` (${email})` : ""}`, email };
  }

  if (providerId === "gemini-cli") {
    const code = parsed.code || trimmed;
    const res = await fetch(meta.tokenUrl!, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: meta.clientId!,
        client_secret: meta.clientSecret!,
        code,
        redirect_uri: session?.redirectUri || meta.redirectUri!,
      }),
    });
    if (!res.ok) throw new Error(`Gemini CLI token exchange failed: ${await res.text()}`);
    const tok = (await res.json()) as any;
    if (effectiveState) await deleteOAuthSession(env, `${providerId}:${effectiveState}`);
    const email = await fetchGoogleUserEmail(tok.access_token).catch(() => "");
    let projectId = "";
    try {
      const pRes = await fetch("https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist", {
        method: "POST",
        headers: { Authorization: `Bearer ${tok.access_token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ metadata: { ideType: 9, platform: 3, pluginType: 2 }, mode: 1 }),
      });
      if (pRes.ok) {
        const pd = (await pRes.json()) as any;
        projectId = pd.cloudaicompanionProject?.id || pd.cloudaicompanionProject || "";
      }
    } catch {}
    const cred = {
      accessToken: tok.access_token,
      refreshToken: tok.refresh_token,
      expiresAt: Date.now() + (tok.expires_in || 3600) * 1000,
      email,
      projectId,
    };
    await appendProviderCredentials(env, providerId, [
      { name: email || "Gemini CLI", apiKey: JSON.stringify(cred), enabled: true },
    ]);
    return { ok: true, message: `Gemini CLI connected${email ? ` (${email})` : ""}`, email };
  }

  if (providerId === "cline" || providerId === "clinepass") {
    const code = parsed.code || trimmed;
    let tokenData: any = null;
    try {
      let b64 = code;
      const pad = 4 - (b64.length % 4);
      if (pad !== 4) b64 += "=".repeat(pad);
      const decoded = Buffer.from(b64, "base64").toString("utf8");
      const lastBrace = decoded.lastIndexOf("}");
      if (lastBrace !== -1) tokenData = JSON.parse(decoded.slice(0, lastBrace + 1));
    } catch {}
    if (!tokenData?.accessToken) {
      const res = await fetch(meta.tokenUrl!, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          grant_type: "authorization_code",
          code,
          client_type: "extension",
          redirect_uri: session?.redirectUri || meta.redirectUri,
        }),
      });
      if (!res.ok) throw new Error(`${providerId} token exchange failed: ${await res.text()}`);
      const d = (await res.json()) as any;
      tokenData = d.data || d;
    }
    const cred = {
      accessToken: tokenData.accessToken,
      refreshToken: tokenData.refreshToken,
      expiresAt: tokenData.expiresAt ? new Date(tokenData.expiresAt).getTime() : Date.now() + 3600_000,
      email: tokenData.email || tokenData.userInfo?.email || "",
    };
    await appendProviderCredentials(env, providerId, [
      { name: cred.email || `${providerId} OAuth`, apiKey: JSON.stringify(cred), enabled: true },
    ]);
    return { ok: true, message: `${providerId} connected${cred.email ? ` (${cred.email})` : ""}`, email: cred.email };
  }

  if (providerId === "xai") {
    if (!session?.codeVerifier) throw new Error("OAuth session expired — restart the flow");
    const code = parsed.code || trimmed;
    const tokenUrl = session.extra?.tokenUrl || meta.tokenUrl!;
    const res = await fetch(tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: meta.clientId!,
        code,
        redirect_uri: session.redirectUri || meta.redirectUri!,
        code_verifier: session.codeVerifier,
      }),
    });
    if (!res.ok) throw new Error(`xAI token exchange failed: ${await res.text()}`);
    const tok = (await res.json()) as any;
    await deleteOAuthSession(env, `${providerId}:${effectiveState}`);
    const email = decodeJwtEmail(tok.id_token) || decodeJwtEmail(tok.access_token);
    const cred = {
      accessToken: tok.access_token,
      refreshToken: tok.refresh_token,
      expiresAt: Date.now() + (tok.expires_in || 3600) * 1000,
      email,
    };
    await appendProviderCredentials(env, providerId, [
      { name: email || "xAI OAuth", apiKey: JSON.stringify(cred), enabled: true },
    ]);
    return { ok: true, message: `xAI connected${email ? ` (${email})` : ""}`, email };
  }

  if (providerId === "kimchi") {
    const token = parsed.params.get("token") || parsed.params.get("access_token") || parsed.code || trimmed;
    const valRes = await fetch("https://api.cast.ai/v1/llm/openai/supported-providers", {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    });
    if (!valRes.ok) throw new Error(`Kimchi token validation failed (${valRes.status})`);
    let email = "";
    try {
      const meRes = await fetch("https://app.kimchi.dev/api/v1/me", {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      });
      if (meRes.ok) {
        const me = (await meRes.json()) as any;
        email = me.email || me.username || "";
      }
    } catch {}
    await appendProviderCredentials(env, providerId, [
      { name: email || "Kimchi OAuth", apiKey: token, enabled: true },
    ]);
    return { ok: true, message: `Kimchi connected${email ? ` (${email})` : ""}`, email };
  }

  if (providerId === "xiaomi-mimo") {
    if (!session?.extra?.privateKeyDerB64) throw new Error("Xiaomi MiMo session expired — restart the flow");
    const uParam = parsed.params.get("u") || trimmed;
    const raw = Buffer.from(uParam, "base64");
    if (raw.length < 61) throw new Error("Invalid encrypted Xiaomi MiMo callback payload");
    const nonce = raw.subarray(0, 12);
    const ephPubRaw = raw.subarray(12, 44);
    const ctAndTag = raw.subarray(44);
    const tag = ctAndTag.subarray(ctAndTag.length - 16);
    const ct = ctAndTag.subarray(0, ctAndTag.length - 16);
    const ephPub = crypto.createPublicKey({
      key: Buffer.concat([Buffer.from("302a300506032b656e032100", "hex"), ephPubRaw]),
      format: "der",
      type: "spki",
    });
    const privKey = crypto.createPrivateKey({
      key: Buffer.from(session.extra.privateKeyDerB64, "base64"),
      format: "der",
      type: "pkcs8",
    });
    const shared = crypto.diffieHellman({ privateKey: privKey, publicKey: ephPub });
    const aesKey = crypto.createHash("sha256").update(shared).digest();
    const decipher = crypto.createDecipheriv("aes-256-gcm", aesKey, nonce);
    decipher.setAuthTag(tag);
    const decrypted = JSON.parse(Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8"));
    await deleteOAuthSession(env, `${providerId}:${effectiveState}`);
    if (!decrypted?.sk) throw new Error("Decrypted Xiaomi MiMo payload missing sk");
    await appendProviderCredentials(env, providerId, [
      { name: decrypted.uid ? `MiMo (${decrypted.uid})` : "Xiaomi MiMo", apiKey: decrypted.sk, enabled: true },
    ]);
    return { ok: true, message: "Xiaomi MiMo connected successfully." };
  }

  if (providerId === "trae") {
    const rt = parsed.params.get("refreshToken") || parsed.params.get("refresh_token") || trimmed;
    const cloudideToken = parsed.params.get("x-cloudide-token") || parsed.params.get("accessToken") || "";
    const res = await fetch(meta.tokenUrl!, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": "Trae/1.0.0",
        ...(cloudideToken ? { "x-cloudide-token": cloudideToken } : {}),
      },
      body: JSON.stringify({
        ClientID: meta.clientId,
        RefreshToken: rt,
        ClientSecret: meta.clientSecret,
        UserID: "",
      }),
    });
    if (!res.ok) throw new Error(`Trae token exchange failed: ${await res.text()}`);
    const data = (await res.json()) as any;
    const r = data?.Result || data?.result || data;
    if (!r?.AccessToken) throw new Error("Trae response missing AccessToken");
    const cred = {
      accessToken: r.AccessToken,
      refreshToken: r.RefreshToken || rt,
      expiresAt: Date.now() + 14 * 86400 * 1000,
    };
    await appendProviderCredentials(env, providerId, [{ name: "Trae OAuth", apiKey: JSON.stringify(cred), enabled: true }]);
    return { ok: true, message: "Trae connected successfully." };
  }

  if (providerId === "zed") {
    if (!session?.extra?.pkcs8B64) throw new Error("Zed session expired — restart the flow");
    const userId = parsed.params.get("user_id") || parsed.params.get("userId");
    const encTok = parsed.params.get("access_token") || parsed.params.get("accessToken");
    if (!userId || !encTok) throw new Error("Zed callback must include user_id and access_token");
    const privKey = crypto.createPrivateKey({
      key: Buffer.from(session.extra.pkcs8B64, "base64"),
      format: "der",
      type: "pkcs8",
    });
    const encBuf = Buffer.from(encTok, "base64url");
    let accessToken = "";
    try {
      accessToken = crypto
        .privateDecrypt({ key: privKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, encBuf)
        .toString("utf8");
    } catch {
      accessToken = crypto
        .privateDecrypt({ key: privKey, padding: crypto.constants.RSA_PKCS1_PADDING }, encBuf)
        .toString("utf8");
    }
    await deleteOAuthSession(env, `${providerId}:${effectiveState}`);
    const cred = {
      accessToken,
      userId,
      systemId: session.extra.systemId,
    };
    await appendProviderCredentials(env, providerId, [
      { name: `Zed (${userId})`, apiKey: JSON.stringify(cred), enabled: true },
    ]);
    return { ok: true, message: `Zed connected (user ${userId})` };
  }

  throw new Error(`Unsupported exchange for ${providerId}`);
}
