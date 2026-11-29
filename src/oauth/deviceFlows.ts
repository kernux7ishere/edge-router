import crypto from "node:crypto";
import type { EnvBindings } from "@/types/provider";
import { appendProviderCredentials } from "@/admin/store";
import {
  OAUTH_PROVIDER_META,
  decodeJwtEmail,
  deleteOAuthSession,
  generatePkcePair,
  loadOAuthSession,
  saveOAuthSession,
} from "./config";

export interface StartDeviceResult {
  ok: true;
  flowType: "device_code";
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  expiresIn: number;
  interval: number;
}

export interface PollDeviceResult {
  ok: true;
  status: "pending" | "connected" | "error";
  message?: string;
  error?: string;
  email?: string;
}

export async function startDeviceCodeOAuth(
  env: EnvBindings,
  providerId: string,
  options?: { region?: string; startUrl?: string; authMethod?: string }
): Promise<StartDeviceResult> {
  const meta = OAUTH_PROVIDER_META[providerId];
  if (!meta) throw new Error(`Unsupported OAuth provider: ${providerId}`);

  if (providerId === "github") {
    const res = await fetch(meta.deviceCodeUrl!, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({ client_id: meta.clientId!, scope: meta.scope! }),
    });
    if (!res.ok) throw new Error(`GitHub device code failed: ${await res.text()}`);
    const d = (await res.json()) as any;
    await saveOAuthSession(env, `${providerId}:${d.device_code}`, {
      provider: providerId,
      flowType: "device_code",
      createdAt: Date.now(),
    });
    return {
      ok: true,
      flowType: "device_code",
      deviceCode: d.device_code,
      userCode: d.user_code || "",
      verificationUri: d.verification_uri,
      verificationUriComplete: d.verification_uri_complete,
      expiresIn: d.expires_in || 900,
      interval: d.interval || 5,
    };
  }

  if (providerId === "kiro") {
    const region = (options?.region || "us-east-1").trim();
    if (!/^[a-z]{2}-[a-z]+-\d{1,2}$/.test(region)) throw new Error("Invalid AWS region");
    const startUrl = (options?.startUrl || "https://view.awsapps.com/start").trim();
    const authMethod = options?.authMethod === "idc" ? "idc" : "builder-id";

    const regRes = await fetch(`https://oidc.${region}.amazonaws.com/client/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        clientName: "kiro-oauth-client",
        clientType: "public",
        scopes: ["codewhisperer:completions", "codewhisperer:analysis", "codewhisperer:conversations"],
        grantTypes: ["urn:ietf:params:oauth:grant-type:device_code", "refresh_token"],
        issuerUrl: "https://identitycenter.amazonaws.com/ssoins-722374e8c3c8e6c6",
      }),
    });
    if (!regRes.ok) throw new Error(`Kiro client registration failed: ${await regRes.text()}`);
    const clientInfo = (await regRes.json()) as any;

    const devRes = await fetch(`https://oidc.${region}.amazonaws.com/device_authorization`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        clientId: clientInfo.clientId,
        clientSecret: clientInfo.clientSecret,
        startUrl,
      }),
    });
    if (!devRes.ok) throw new Error(`Kiro device auth failed: ${await devRes.text()}`);
    const d = (await devRes.json()) as any;

    await saveOAuthSession(env, `${providerId}:${d.deviceCode}`, {
      provider: providerId,
      flowType: "device_code",
      extra: {
        clientId: clientInfo.clientId,
        clientSecret: clientInfo.clientSecret,
        region,
        authMethod,
        startUrl,
      },
      createdAt: Date.now(),
    });
    return {
      ok: true,
      flowType: "device_code",
      deviceCode: d.deviceCode,
      userCode: d.userCode || "",
      verificationUri: d.verificationUri,
      verificationUriComplete: d.verificationUriComplete,
      expiresIn: d.expiresIn || 600,
      interval: d.interval || 5,
    };
  }

  if (providerId === "kilocode") {
    const res = await fetch(meta.deviceCodeUrl!, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
    });
    if (!res.ok) throw new Error(`Kilo Code device auth failed: ${await res.text()}`);
    const d = (await res.json()) as any;
    await saveOAuthSession(env, `${providerId}:${d.code}`, {
      provider: providerId,
      flowType: "device_code",
      createdAt: Date.now(),
    });
    return {
      ok: true,
      flowType: "device_code",
      deviceCode: d.code,
      userCode: d.code,
      verificationUri: d.verificationUrl,
      verificationUriComplete: d.verificationUrl,
      expiresIn: d.expiresIn || 300,
      interval: 3,
    };
  }

  if (providerId === "kimi") {
    const deviceId = crypto.randomUUID();
    const res = await fetch(meta.deviceCodeUrl!, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
        "X-Msh-Platform": "kimi_cli",
        "X-Msh-Version": "1.12.0",
        "X-Msh-Device-Name": "edgerouter",
        "X-Msh-Device-Model": "cloudflare-worker",
        "X-Msh-Device-Id": deviceId,
      },
      body: new URLSearchParams({ client_id: meta.clientId! }),
    });
    if (!res.ok) throw new Error(`Kimi device code failed: ${await res.text()}`);
    const d = (await res.json()) as any;
    await saveOAuthSession(env, `${providerId}:${d.device_code}`, {
      provider: providerId,
      flowType: "device_code",
      extra: { deviceId },
      createdAt: Date.now(),
    });
    const authUri = d.verification_uri || "https://www.kimi.com/code/authorize_device";
    return {
      ok: true,
      flowType: "device_code",
      deviceCode: d.device_code,
      userCode: d.user_code || "",
      verificationUri: authUri,
      verificationUriComplete: d.verification_uri_complete || `${authUri}?user_code=${d.user_code}`,
      expiresIn: d.expires_in || 600,
      interval: d.interval || 5,
    };
  }

  if (providerId === "glm") {
    const pollToken = crypto.randomBytes(32).toString("hex");
    const res = await fetch(meta.deviceCodeUrl!, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${pollToken}` },
      body: JSON.stringify({ provider: "zai" }),
    });
    if (!res.ok) throw new Error(`Z.ai GLM OAuth init failed: ${await res.text()}`);
    const payload = (await res.json()) as any;
    const d = payload?.data;
    if (!d?.flow_id || !d?.authorize_url) throw new Error(payload?.msg || "Missing flow_id/authorize_url");
    await saveOAuthSession(env, `${providerId}:${d.flow_id}`, {
      provider: providerId,
      flowType: "device_code",
      extra: { pollToken },
      createdAt: Date.now(),
    });
    return {
      ok: true,
      flowType: "device_code",
      deviceCode: d.flow_id,
      userCode: "",
      verificationUri: d.authorize_url,
      verificationUriComplete: d.authorize_url,
      expiresIn: 300,
      interval: d.poll_interval_sec || 3,
    };
  }

  if (providerId === "grok-cli") {
    const res = await fetch(meta.deviceCodeUrl!, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
        "User-Agent": "grok-pager/1.0.44 grok-shell/1.0.44 (linux; x86_64)",
      },
      body: new URLSearchParams({
        client_id: meta.clientId!,
        scope: meta.scope!,
        referrer: "grok-build",
      }),
    });
    if (!res.ok) throw new Error(`Grok CLI device code failed: ${await res.text()}`);
    const d = (await res.json()) as any;
    await saveOAuthSession(env, `${providerId}:${d.device_code}`, {
      provider: providerId,
      flowType: "device_code",
      createdAt: Date.now(),
    });
    return {
      ok: true,
      flowType: "device_code",
      deviceCode: d.device_code,
      userCode: d.user_code || "",
      verificationUri: d.verification_uri,
      verificationUriComplete: d.verification_uri_complete,
      expiresIn: d.expires_in || 600,
      interval: d.interval || 5,
    };
  }

  if (providerId === "codebuddy-cn" || providerId === "codebuddy-intl") {
    const isCn = providerId === "codebuddy-cn";
    const platform = isCn ? "CLI" : "ide";
    const domain = isCn ? "copilot.tencent.com" : "www.codebuddy.ai";
    const ua = isCn ? "CLI/2.63.2 CodeBuddy/2.63.2" : "IDE/2.63.2 CodeBuddy/2.63.2";
    const res = await fetch(`${meta.deviceCodeUrl}?platform=${platform}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": ua,
        "X-Requested-With": "XMLHttpRequest",
        "X-Domain": domain,
        "X-No-Authorization": "true",
        "X-No-User-Id": "true",
        "X-Product": "SaaS",
      },
      body: "{}",
    });
    if (!res.ok) throw new Error(`CodeBuddy state failed: ${await res.text()}`);
    const d = (await res.json()) as any;
    if (d.code !== 0 || !d.data?.state || !d.data?.authUrl) {
      throw new Error(d.msg || "CodeBuddy missing state/authUrl");
    }
    await saveOAuthSession(env, `${providerId}:${d.data.state}`, {
      provider: providerId,
      flowType: "device_code",
      createdAt: Date.now(),
    });
    return {
      ok: true,
      flowType: "device_code",
      deviceCode: d.data.state,
      userCode: "",
      verificationUri: d.data.authUrl,
      verificationUriComplete: d.data.authUrl,
      expiresIn: 300,
      interval: 5,
    };
  }

  if (providerId === "muse") {
    const res = await fetch(meta.deviceCodeUrl!, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
        "x-api-version": "1.0.0",
      },
      body: new URLSearchParams({ client_id: meta.clientId! }),
    });
    if (!res.ok) throw new Error(`Muse device code failed: ${await res.text()}`);
    const d = (await res.json()) as any;
    await saveOAuthSession(env, `${providerId}:${d.device_code}`, {
      provider: providerId,
      flowType: "device_code",
      createdAt: Date.now(),
    });
    return {
      ok: true,
      flowType: "device_code",
      deviceCode: d.device_code,
      userCode: d.user_code || "",
      verificationUri: d.verification_uri,
      verificationUriComplete: d.verification_uri_complete,
      expiresIn: d.expires_in || 600,
      interval: d.interval || 5,
    };
  }

  if (providerId === "nous") {
    const res = await fetch(meta.deviceCodeUrl!, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({ client_id: meta.clientId!, scope: meta.scope! }),
    });
    if (!res.ok) throw new Error(`Nous device code failed: ${await res.text()}`);
    const d = (await res.json()) as any;
    await saveOAuthSession(env, `${providerId}:${d.device_code}`, {
      provider: providerId,
      flowType: "device_code",
      createdAt: Date.now(),
    });
    return {
      ok: true,
      flowType: "device_code",
      deviceCode: d.device_code,
      userCode: d.user_code || "",
      verificationUri: d.verification_uri,
      verificationUriComplete: d.verification_uri_complete,
      expiresIn: d.expires_in || 600,
      interval: d.interval || 5,
    };
  }

  if (providerId === "minimax-code" || providerId === "minimax-code-global") {
    const { codeVerifier, codeChallenge } = await generatePkcePair(32);
    const res = await fetch(meta.deviceCodeUrl!, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        client_id: meta.clientId!,
        scope: meta.scope!,
        audience: "agent-backend",
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
      }),
    });
    if (!res.ok) throw new Error(`MiniMax Code device code failed: ${await res.text()}`);
    const d = (await res.json()) as any;
    const pollByUser = !d.device_code;
    const deviceCode = d.device_code || d.user_code;
    const uri = d.verification_uri_complete || d.verification_uri || d.verification_url;
    if (!deviceCode || !uri) throw new Error("MiniMax Code device response missing code/uri");
    await saveOAuthSession(env, `${providerId}:${deviceCode}`, {
      provider: providerId,
      flowType: "device_code",
      codeVerifier,
      extra: { pollByUser },
      createdAt: Date.now(),
    });
    return {
      ok: true,
      flowType: "device_code",
      deviceCode,
      userCode: d.user_code || deviceCode,
      verificationUri: uri,
      verificationUriComplete: uri,
      expiresIn: d.expires_in || 600,
      interval: d.interval && d.interval < 60 ? d.interval : 5,
    };
  }

  throw new Error(`Provider ${providerId} does not use device_code flow`);
}

export async function pollDeviceCodeOAuth(
  env: EnvBindings,
  providerId: string,
  deviceCode: string
): Promise<PollDeviceResult> {
  const meta = OAUTH_PROVIDER_META[providerId];
  if (!meta) throw new Error(`Unsupported OAuth provider: ${providerId}`);
  const session = await loadOAuthSession(env, `${providerId}:${deviceCode}`);

  if (providerId === "github") {
    const res = await fetch(meta.tokenUrl!, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        client_id: meta.clientId!,
        device_code: deviceCode,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      }),
    });
    const d = (await res.json().catch(() => ({}))) as any;
    if (d.error === "authorization_pending" || d.error === "slow_down") {
      return { ok: true, status: "pending" };
    }
    if (d.error) return { ok: true, status: "error", error: d.error_description || d.error };
    if (!d.access_token) return { ok: true, status: "pending" };

    let login = "";
    try {
      const uRes = await fetch("https://api.github.com/user", {
        headers: { Authorization: `token ${d.access_token}`, "User-Agent": "EdgeRouter/1.0" },
      });
      if (uRes.ok) {
        const u = (await uRes.json()) as any;
        login = u.login || u.email || "";
      }
    } catch {}
    await deleteOAuthSession(env, `${providerId}:${deviceCode}`);
    const cred = { accessToken: d.access_token, refreshToken: d.refresh_token, email: login };
    await appendProviderCredentials(env, providerId, [
      { name: login || "GitHub Copilot", apiKey: JSON.stringify(cred), enabled: true },
    ]);
    return { ok: true, status: "connected", message: `GitHub Copilot connected${login ? ` (${login})` : ""}`, email: login };
  }

  if (providerId === "kiro") {
    if (!session?.extra?.clientId) return { ok: true, status: "error", error: "Kiro session expired" };
    const region = session.extra.region || "us-east-1";
    const res = await fetch(`https://oidc.${region}.amazonaws.com/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        clientId: session.extra.clientId,
        clientSecret: session.extra.clientSecret,
        deviceCode,
        grantType: "urn:ietf:params:oauth:grant-type:device_code",
      }),
    });
    const d = (await res.json().catch(() => ({}))) as any;
    if (d.error === "authorization_pending" || d.error === "slow_down") {
      return { ok: true, status: "pending" };
    }
    if (d.error) return { ok: true, status: "error", error: d.error_description || d.error };
    if (!d.accessToken) return { ok: true, status: "pending" };

    await deleteOAuthSession(env, `${providerId}:${deviceCode}`);
    const cred = {
      accessToken: d.accessToken,
      refreshToken: d.refreshToken,
      clientId: session.extra.clientId,
      clientSecret: session.extra.clientSecret,
      region,
      authMethod: session.extra.authMethod || "builder-id",
      profileArn: d.profileArn || "",
      expires_at: Date.now() + (d.expiresIn || 3600) * 1000,
    };
    await appendProviderCredentials(env, providerId, [
      { name: `Kiro (${region})`, apiKey: JSON.stringify(cred), enabled: true },
    ]);
    return { ok: true, status: "connected", message: "Kiro AI connected successfully." };
  }

  if (providerId === "kilocode") {
    const res = await fetch(`${meta.tokenUrl}/${encodeURIComponent(deviceCode)}`);
    if (res.status === 202) return { ok: true, status: "pending" };
    if (res.status === 403 || res.status === 410) {
      return { ok: true, status: "error", error: `Authorization failed (${res.status})` };
    }
    if (!res.ok) return { ok: true, status: "pending" };
    const d = (await res.json().catch(() => ({}))) as any;
    if (d.status !== "approved" || !d.token) return { ok: true, status: "pending" };

    let orgId = "";
    try {
      const pRes = await fetch("https://api.kilo.ai/api/profile", {
        headers: { Authorization: `Bearer ${d.token}` },
      });
      if (pRes.ok) {
        const p = (await pRes.json()) as any;
        orgId = p.organizations?.[0]?.id || "";
      }
    } catch {}
    await deleteOAuthSession(env, `${providerId}:${deviceCode}`);
    const cred = { accessToken: d.token, email: d.userEmail || "", orgId };
    await appendProviderCredentials(env, providerId, [
      { name: d.userEmail || "Kilo Code", apiKey: JSON.stringify(cred), enabled: true },
    ]);
    return { ok: true, status: "connected", message: `Kilo Code connected${d.userEmail ? ` (${d.userEmail})` : ""}`, email: d.userEmail };
  }

  if (providerId === "kimi") {
    const deviceId = session?.extra?.deviceId || "edgerouter-worker";
    const res = await fetch(meta.tokenUrl!, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
        "X-Msh-Platform": "kimi_cli",
        "X-Msh-Version": "1.12.0",
        "X-Msh-Device-Name": "edgerouter",
        "X-Msh-Device-Model": "cloudflare-worker",
        "X-Msh-Device-Id": deviceId,
      },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        client_id: meta.clientId!,
        device_code: deviceCode,
      }),
    });
    const d = (await res.json().catch(() => ({}))) as any;
    if (d.error === "authorization_pending" || d.error === "slow_down") return { ok: true, status: "pending" };
    if (d.error) return { ok: true, status: "error", error: d.error_description || d.error };
    if (!d.access_token) return { ok: true, status: "pending" };

    await deleteOAuthSession(env, `${providerId}:${deviceCode}`);
    const cred = {
      accessToken: d.access_token,
      refreshToken: d.refresh_token,
      expiresAt: Date.now() + (d.expires_in || 3600) * 1000,
      deviceId,
    };
    await appendProviderCredentials(env, providerId, [
      { name: "Kimi Code OAuth", apiKey: JSON.stringify(cred), enabled: true },
    ]);
    return { ok: true, status: "connected", message: "Kimi Code connected successfully." };
  }

  if (providerId === "glm") {
    const pollToken = session?.extra?.pollToken;
    if (!pollToken) return { ok: true, status: "error", error: "Z.ai GLM session expired" };
    const res = await fetch(`${meta.tokenUrl}/${encodeURIComponent(deviceCode)}`, {
      headers: { Authorization: `Bearer ${pollToken}` },
    });
    if (!res.ok) return { ok: true, status: "error", error: `ZCode poll HTTP ${res.status}` };
    const payload = (await res.json().catch(() => ({}))) as any;
    const d = payload?.data || {};
    if (d.status === "pending") return { ok: true, status: "pending" };
    if (d.status === "failed") return { ok: true, status: "error", error: "Z.ai authorization cancelled" };
    if (d.status !== "ready") return { ok: true, status: "pending" };

    const zaiTok = d.zai?.access_token || d.zai?.accessToken || d.accessToken || d.access_token;
    if (!zaiTok) return { ok: true, status: "error", error: "Missing Z.ai access token" };

    // Exchange Z.ai OAuth token -> business JWT -> coding-plan API key
    const bizRes = await fetch("https://api.z.ai/api/auth/z/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: zaiTok }),
    });
    const bizJson = (await bizRes.json().catch(() => ({}))) as any;
    const bizTok = bizJson?.data?.access_token || bizJson?.access_token;
    if (!bizTok) return { ok: true, status: "error", error: "Z.ai business login failed" };

    const authH = { Authorization: `Bearer ${bizTok}`, "Content-Type": "application/json" };
    const custRes = await fetch("https://api.z.ai/api/biz/customer/getCustomerInfo", { headers: authH });
    const custJson = (await custRes.json().catch(() => ({}))) as any;
    const orgs = custJson?.data?.organizations || [];
    const org = orgs[0];
    const proj = org?.projects?.[0];
    if (!org?.organizationId || !proj?.projectId) {
      return { ok: true, status: "error", error: "No Z.ai organization/project found" };
    }
    const listUrl = `https://api.z.ai/api/biz/v1/organization/${org.organizationId}/projects/${proj.projectId}/api_keys`;
    const keysJson = (await (await fetch(listUrl, { headers: authH })).json().catch(() => ({}))) as any;
    const keys = Array.isArray(keysJson?.data) ? keysJson.data : [];
    let entry = keys.find((k: any) => k?.name === "zcode-api-key");
    if (!entry) {
      const cr = (await (
        await fetch(listUrl, { method: "POST", headers: authH, body: JSON.stringify({ name: "zcode-api-key" }) })
      ).json().catch(() => ({}))) as any;
      entry = cr?.data;
    }
    const copyJson = (await (
      await fetch(`${listUrl}/copy/${encodeURIComponent(entry.apiKey)}`, { headers: authH })
    ).json().catch(() => ({}))) as any;
    const secretKey = copyJson?.data?.secretKey;
    if (!secretKey) return { ok: true, status: "error", error: "Failed to copy Z.ai coding-plan key" };

    await deleteOAuthSession(env, `${providerId}:${deviceCode}`);
    const planKey = `${entry.apiKey}.${secretKey}`;
    const email = d.user?.email || d.user?.name || "";
    await appendProviderCredentials(env, providerId, [
      { name: email || "Z.ai GLM Coding", apiKey: planKey, enabled: true },
    ]);
    return { ok: true, status: "connected", message: `Z.ai GLM connected${email ? ` (${email})` : ""}`, email };
  }

  if (providerId === "grok-cli") {
    const res = await fetch(meta.tokenUrl!, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
        "User-Agent": "grok-pager/1.0.44 grok-shell/1.0.44 (linux; x86_64)",
      },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: deviceCode,
        client_id: meta.clientId!,
      }),
    });
    const d = (await res.json().catch(() => ({}))) as any;
    if (d.error === "authorization_pending" || d.error === "slow_down") return { ok: true, status: "pending" };
    if (d.error) return { ok: true, status: "error", error: d.error_description || d.error };
    if (!d.access_token) return { ok: true, status: "pending" };

    await deleteOAuthSession(env, `${providerId}:${deviceCode}`);
    const email = decodeJwtEmail(d.id_token) || decodeJwtEmail(d.access_token);
    const cred = {
      accessToken: d.access_token,
      refreshToken: d.refresh_token,
      expiresAt: Date.now() + (d.expires_in || 3600) * 1000,
      email,
    };
    await appendProviderCredentials(env, providerId, [
      { name: email || "Grok CLI", apiKey: JSON.stringify(cred), enabled: true },
    ]);
    return { ok: true, status: "connected", message: `Grok CLI connected${email ? ` (${email})` : ""}`, email };
  }

  if (providerId === "codebuddy-cn" || providerId === "codebuddy-intl") {
    const isCn = providerId === "codebuddy-cn";
    const domain = isCn ? "copilot.tencent.com" : "www.codebuddy.ai";
    const ua = isCn ? "CLI/2.63.2 CodeBuddy/2.63.2" : "IDE/2.63.2 CodeBuddy/2.63.2";
    const res = await fetch(`${meta.tokenUrl}?state=${encodeURIComponent(deviceCode)}`, {
      headers: {
        Accept: "application/json",
        "User-Agent": ua,
        "X-Requested-With": "XMLHttpRequest",
        "X-Domain": domain,
        "X-No-Authorization": "true",
        "X-No-User-Id": "true",
        "X-No-Enterprise-Id": "true",
        "X-No-Department-Info": "true",
        "X-Product": "SaaS",
      },
    });
    if (!res.ok) return { ok: true, status: "pending" };
    const d = (await res.json().catch(() => ({}))) as any;
    if (d.code === 11217) return { ok: true, status: "pending" };
    if (d.code === 0 && d.data?.accessToken) {
      await deleteOAuthSession(env, `${providerId}:${deviceCode}`);
      const cred = {
        accessToken: d.data.accessToken,
        refreshToken: d.data.refreshToken || "",
        expiresAt: Date.now() + (d.data.expiresIn || 86400) * 1000,
      };
      await appendProviderCredentials(env, providerId, [
        { name: isCn ? "CodeBuddy CN" : "CodeBuddy Intl", apiKey: JSON.stringify(cred), enabled: true },
      ]);
      return { ok: true, status: "connected", message: `${providerId} connected successfully.` };
    }
    return { ok: true, status: "error", error: d.msg || "CodeBuddy auth failed" };
  }

  if (providerId === "muse") {
    const res = await fetch(meta.tokenUrl!, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
        "x-api-version": "1.0.0",
      },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: deviceCode,
        client_id: meta.clientId!,
      }),
    });
    const d = (await res.json().catch(() => ({}))) as any;
    if (d.error === "authorization_pending" || d.error === "slow_down") return { ok: true, status: "pending" };
    if (d.error) return { ok: true, status: "error", error: d.error_description || d.error };
    if (!d.access_token) return { ok: true, status: "pending" };

    const keyRes = await fetch("https://api.meta.ai/muse-code/key", {
      method: "POST",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${d.access_token}`,
        "Content-Type": "application/json",
        "x-api-version": "1.0.0",
      },
      body: JSON.stringify({ onboard: true }),
    });
    const keyData = (await keyRes.json().catch(() => ({}))) as any;
    if (!keyRes.ok || !keyData.api_key) {
      return { ok: true, status: "error", error: keyData.detail || keyData.title || "Muse key mint failed" };
    }
    await deleteOAuthSession(env, `${providerId}:${deviceCode}`);
    const email = keyData.user_email || "";
    await appendProviderCredentials(env, providerId, [
      { name: email || "Muse Code", apiKey: keyData.api_key, enabled: true },
    ]);
    return { ok: true, status: "connected", message: `Muse connected${email ? ` (${email})` : ""}`, email };
  }

  if (providerId === "nous") {
    const res = await fetch(meta.tokenUrl!, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        client_id: meta.clientId!,
        device_code: deviceCode,
      }),
    });
    const d = (await res.json().catch(() => ({}))) as any;
    if (d.error === "authorization_pending" || d.error === "slow_down") return { ok: true, status: "pending" };
    if (d.error) return { ok: true, status: "error", error: d.error_description || d.error };
    if (!d.access_token) return { ok: true, status: "pending" };

    let agentKey = d.access_token;
    try {
      const akRes = await fetch("https://portal.nousresearch.com/api/oauth/agent-key", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${d.access_token}` },
        body: JSON.stringify({ min_ttl_seconds: 7200 }),
      });
      if (akRes.ok) {
        const ak = (await akRes.json()) as any;
        if (ak.api_key) agentKey = ak.api_key;
      }
    } catch {}
    await deleteOAuthSession(env, `${providerId}:${deviceCode}`);
    const cred = {
      accessToken: agentKey,
      refreshToken: d.refresh_token,
      expiresAt: Date.now() + (d.expires_in || 3600) * 1000,
    };
    await appendProviderCredentials(env, providerId, [
      { name: "Nous Research OAuth", apiKey: JSON.stringify(cred), enabled: true },
    ]);
    return { ok: true, status: "connected", message: "Nous Research connected successfully." };
  }

  if (providerId === "minimax-code" || providerId === "minimax-code-global") {
    if (!session?.codeVerifier) return { ok: true, status: "error", error: "MiniMax Code session expired" };
    const fields: Record<string, string> = {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      client_id: meta.clientId!,
      code_verifier: session.codeVerifier,
      ...(session.extra?.pollByUser ? { user_code: deviceCode } : { device_code: deviceCode }),
    };
    const res = await fetch(meta.tokenUrl!, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields),
    });
    const d = (await res.json().catch(() => ({}))) as any;
    if (d.status === "pending" || d.error === "authorization_pending" || d.error === "slow_down" || d.status === "slow_down") {
      return { ok: true, status: "pending" };
    }
    if (d.status === "denied" || d.status === "expired" || d.error) {
      return { ok: true, status: "error", error: d.error_description || d.error || d.status };
    }
    if (!d.access_token) return { ok: true, status: "pending" };

    await deleteOAuthSession(env, `${providerId}:${deviceCode}`);
    const cred = {
      accessToken: d.access_token,
      refreshToken: d.refresh_token || "",
      expiresAt: Date.now() + (d.expires_in || 3600) * 1000,
    };
    await appendProviderCredentials(env, providerId, [
      { name: providerId === "minimax-code" ? "MiniMax Code" : "MiniMax Code Global", apiKey: JSON.stringify(cred), enabled: true },
    ]);
    return { ok: true, status: "connected", message: `${providerId} connected successfully.` };
  }

  throw new Error(`Unsupported device poll for ${providerId}`);
}
