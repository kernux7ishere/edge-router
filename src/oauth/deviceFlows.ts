import crypto from "node:crypto";
import type { EnvBindings } from "@/types/provider";
import { appendProviderCredentials } from "@/admin/store";
import {
  OAUTH_PROVIDER_META,
  deleteOAuthSession,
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

  throw new Error(`Unsupported device poll for ${providerId}`);
}
