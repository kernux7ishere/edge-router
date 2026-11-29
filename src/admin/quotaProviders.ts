import type { EnvBindings } from "@/types/provider";
import { getValidProviderAccessToken, parseStoredOAuthCredential } from "@/oauth/config";
import { getValidKiroAccessToken, parseKiroCredential } from "@/oauth/kiro";
import type { ConnectionQuotaResult, QuotaRow } from "./quotaTracker";

type QuotaPartial = Omit<ConnectionQuotaResult, "connectionId" | "provider" | "fetchedAt">;

function pctRow(key: string, name: string, usedPct: number, resetAt: string | null): QuotaRow {
  const used = Math.max(0, Math.min(100, Math.round(usedPct * 100) / 100));
  const rem = Math.max(0, Math.min(100, Math.round((100 - used) * 100) / 100));
  return { key, name, used, total: 100, remainingPercentage: rem, resetAt };
}

function isoReset(val: unknown): string | null {
  if (!val) return null;
  try {
    if (typeof val === "number" && Number.isFinite(val)) {
      return new Date(val < 1e12 ? val * 1000 : val).toISOString();
    }
    if (typeof val === "string" && val.trim()) {
      if (/^\d+$/.test(val.trim())) {
        const n = Number(val.trim());
        return new Date(n < 1e12 ? n * 1000 : n).toISOString();
      }
      const d = new Date(val);
      return Number.isFinite(d.getTime()) ? d.toISOString() : null;
    }
  } catch {}
  return null;
}

export async function fetchExtendedProviderQuota(
  env: EnvBindings,
  providerId: string,
  rawCredential: string
): Promise<QuotaPartial | null> {
  const freshRaw = await getValidProviderAccessToken(env, providerId, rawCredential).catch(() => rawCredential);
  const parsed = parseStoredOAuthCredential(freshRaw);
  const token = String(parsed?.accessToken || parsed?.access_token || parsed?.apiKey || freshRaw || "").trim();

  if (providerId === "claude") {
    const res = await fetch("https://api.anthropic.com/api/oauth/usage?cedar_ember=1", {
      headers: {
        Authorization: `Bearer ${token}`,
        "anthropic-beta": "oauth-2025-04-20",
        "anthropic-version": "2023-06-01",
        "User-Agent": "claude-cli/2.1.322 (external, cli)",
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      return { plan: "Claude Code", quotas: [], quotaSupported: true, message: `Claude usage HTTP ${res.status}` };
    }
    const d = (await res.json().catch(() => ({}))) as any;
    const quotas: QuotaRow[] = [];
    if (typeof d.five_hour?.utilization === "number") {
      quotas.push(pctRow("five_hour", "Session (5h)", d.five_hour.utilization, isoReset(d.five_hour.resets_at)));
    }
    if (typeof d.seven_day?.utilization === "number") {
      quotas.push(pctRow("seven_day", "Weekly (7d)", d.seven_day.utilization, isoReset(d.seven_day.resets_at)));
    }
    if (typeof d.seven_day_opus?.utilization === "number") {
      quotas.push(pctRow("seven_day_opus", "Opus (7d)", d.seven_day_opus.utilization, isoReset(d.seven_day_opus.resets_at)));
    }
    if (typeof d.seven_day_sonnet?.utilization === "number") {
      quotas.push(pctRow("seven_day_sonnet", "Sonnet (7d)", d.seven_day_sonnet.utilization, isoReset(d.seven_day_sonnet.resets_at)));
    }
    return { plan: "Claude Code", quotas, quotaSupported: true };
  }

  if (providerId === "codex") {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    };
    if (parsed?.chatgptAccountId) headers["ChatGPT-Account-ID"] = parsed.chatgptAccountId;
    const res = await fetch("https://chatgpt.com/backend-api/wham/usage", {
      headers,
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      return { plan: "Codex", quotas: [], quotaSupported: true, message: `Codex usage HTTP ${res.status}` };
    }
    const d = (await res.json().catch(() => ({}))) as any;
    const quotas: QuotaRow[] = [];
    const rl = d.rate_limit || d;
    if (rl.primary_window) {
      quotas.push(pctRow("session", "Session (5h)", Number(rl.primary_window.used_percent ?? 0), isoReset(rl.primary_window.reset_at)));
    }
    if (rl.secondary_window) {
      quotas.push(pctRow("weekly", "Weekly (7d)", Number(rl.secondary_window.used_percent ?? 0), isoReset(rl.secondary_window.reset_at)));
    }
    return { plan: d.plan_type || "Codex", quotas, quotaSupported: true };
  }

  if (providerId === "github") {
    const res = await fetch("https://api.github.com/copilot_internal/user", {
      headers: {
        Authorization: `token ${token}`,
        Accept: "application/json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "GitHubCopilotChat/0.26.7",
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      return { plan: "GitHub Copilot", quotas: [], quotaSupported: true, message: `GitHub usage HTTP ${res.status}` };
    }
    const d = (await res.json().catch(() => ({}))) as any;
    const quotas: QuotaRow[] = [];
    if (d.quota_snapshots) {
      const resetAt = isoReset(d.quota_reset_date);
      for (const [k, label] of [
        ["chat", "Chat"],
        ["completions", "Completions"],
        ["premium_interactions", "Premium"],
      ] as const) {
        const q = d.quota_snapshots[k];
        if (!q) continue;
        const total = Number(q.entitlement) || 0;
        const rem = Number(q.remaining) || 0;
        const used = Math.max(0, total - rem);
        quotas.push({
          key: k,
          name: label,
          used,
          total,
          remainingPercentage: q.unlimited ? 100 : total > 0 ? Math.round((rem / total) * 100) : 0,
          resetAt,
          unlimited: Boolean(q.unlimited),
        });
      }
    }
    return { plan: d.copilot_plan || "GitHub Copilot", quotas, quotaSupported: true };
  }

  if (providerId === "gemini-cli") {
    const projectId = parsed?.projectId || "";
    if (!projectId) {
      return { plan: "Gemini CLI", quotas: [], quotaSupported: true, message: "Project ID missing — reconnect Gemini CLI." };
    }
    const res = await fetch("https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ project: projectId }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      return { plan: "Gemini CLI", quotas: [], quotaSupported: true, message: `Gemini CLI quota HTTP ${res.status}` };
    }
    const d = (await res.json().catch(() => ({}))) as any;
    const quotas: QuotaRow[] = [];
    for (const b of Array.isArray(d.buckets) ? d.buckets : []) {
      if (!b.modelId || b.remainingFraction == null) continue;
      const frac = Math.max(0, Math.min(1, Number(b.remainingFraction) || 0));
      const total = 1000;
      const rem = Math.round(total * frac);
      quotas.push({
        key: b.modelId,
        name: b.modelId,
        used: total - rem,
        total,
        remainingPercentage: Math.round(frac * 100),
        resetAt: isoReset(b.resetTime),
      });
    }
    return { plan: "Gemini CLI", quotas, quotaSupported: true };
  }

  if (providerId === "kiro") {
    const kiroCred = parseKiroCredential(rawCredential);
    const { accessToken, profileArn } = await getValidKiroAccessToken(rawCredential, env);
    const params = new URLSearchParams({
      isEmailRequired: "true",
      origin: "AI_EDITOR",
      resourceType: "AGENTIC_REQUEST",
      ...(profileArn ? { profileArn } : {}),
    });
    const res = await fetch(`https://codewhisperer.us-east-1.amazonaws.com/getUsageLimits?${params.toString()}`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
        ...(kiroCred.authMethod === "api_key" ? { tokentype: "API_KEY" } : {}),
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      return { plan: "Kiro", quotas: [], quotaSupported: true, message: `Kiro usage HTTP ${res.status}` };
    }
    const d = (await res.json().catch(() => ({}))) as any;
    const resetAt = isoReset(d.nextDateReset || d.resetDate);
    const quotas: QuotaRow[] = [];
    for (const b of Array.isArray(d.usageBreakdownList) ? d.usageBreakdownList : []) {
      const used = Number(b.currentUsageWithPrecision) || 0;
      const total = Number(b.usageLimitWithPrecision) || 0;
      const key = String(b.resourceType || "credits").toLowerCase();
      quotas.push({
        key,
        name: b.displayName || key,
        used,
        total,
        remainingPercentage: total > 0 ? Math.max(0, Math.round(((total - used) / total) * 100)) : 0,
        resetAt,
      });
    }
    return { plan: d.subscriptionInfo?.subscriptionTitle || "Kiro", quotas, quotaSupported: true };
  }

  if (providerId === "kimi") {
    const res = await fetch("https://api.kimi.com/coding/v1/usages", {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "X-Msh-Platform": "kimi_cli",
        "X-Msh-Version": "1.12.0",
        "X-Msh-Device-Id": parsed?.deviceId || "edgerouter-worker",
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      return { plan: "Kimi", quotas: [], quotaSupported: true, message: `Kimi usage HTTP ${res.status}` };
    }
    const d = (await res.json().catch(() => ({}))) as any;
    const quotas: QuotaRow[] = [];
    if (d.usage) {
      const total = Number(d.usage.limit) || 0;
      const used = Number(d.usage.used) || 0;
      quotas.push({
        key: "weekly",
        name: "Weekly",
        used,
        total,
        remainingPercentage: total > 0 ? Math.max(0, Math.round(((total - used) / total) * 100)) : 0,
        resetAt: isoReset(d.usage.resetTime),
      });
    }
    for (const lim of Array.isArray(d.limits) ? d.limits : []) {
      const det = lim.detail || lim;
      const total = Number(det.limit) || 0;
      const used = Number(det.used) || 0;
      quotas.push({
        key: `win_${lim.window?.duration || quotas.length}`,
        name: lim.window?.duration ? `Window (${lim.window.duration}m)` : "Rate Limit",
        used,
        total,
        remainingPercentage: total > 0 ? Math.max(0, Math.round(((total - used) / total) * 100)) : 0,
        resetAt: isoReset(det.resetTime),
      });
    }
    return { plan: d.user?.membership?.level || "Kimi", quotas, quotaSupported: true };
  }

  if (providerId === "glm" || providerId === "glm-cn") {
    const url =
      providerId === "glm-cn"
        ? "https://open.bigmodel.cn/api/monitor/usage/quota/limit"
        : "https://api.z.ai/api/monitor/usage/quota/limit";
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      return { plan: "GLM", quotas: [], quotaSupported: true, message: `GLM usage HTTP ${res.status}` };
    }
    const json = (await res.json().catch(() => ({}))) as any;
    const limits = Array.isArray(json?.data?.limits) ? json.data.limits : [];
    const quotas: QuotaRow[] = limits
      .filter((l: any) => l && (l.type === "TOKENS_LIMIT" || l.type === "CREDIT_LIMIT"))
      .map((l: any, idx: number) => {
        const label = l.unit === 3 ? `Session (${l.number}h)` : l.unit === 6 ? "Weekly (7d)" : `Limit ${idx + 1}`;
        return pctRow(`glm_${idx}`, label, Number(l.percentage) || 0, isoReset(l.nextResetTime));
      });
    return { plan: json?.data?.level || "GLM", quotas, quotaSupported: true };
  }

  if (providerId === "minimax" || providerId === "minimax-cn") {
    const url =
      providerId === "minimax-cn"
        ? "https://www.minimaxi.com/v1/api/openplatform/coding_plan/remains"
        : "https://www.minimax.io/v1/token_plan/remains";
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      return { plan: "MiniMax", quotas: [], quotaSupported: true, message: `MiniMax usage HTTP ${res.status}` };
    }
    const json = (await res.json().catch(() => ({}))) as any;
    const list = Array.isArray(json?.model_remains) ? json.model_remains : [];
    const quotas: QuotaRow[] = [];
    for (const m of list.slice(0, 6)) {
      const remPct = m.current_interval_remaining_percent ?? m.currentIntervalRemainingPercent;
      if (typeof remPct === "number") {
        quotas.push(pctRow(m.model_name || "minimax", m.model_name || "MiniMax", 100 - remPct, isoReset(m.end_time)));
      }
    }
    return { plan: "MiniMax", quotas, quotaSupported: true };
  }

  if (providerId === "clinepass" || providerId === "cline") {
    const isJwt = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/.test(token);
    const auth = isJwt ? `Bearer workos:${token}` : `Bearer ${token}`;
    const res = await fetch("https://api.cline.bot/api/v1/users/me/plan/usage-limits", {
      headers: { Authorization: auth, Accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      return { plan: providerId, quotas: [], quotaSupported: true, message: `Cline usage HTTP ${res.status}` };
    }
    const json = (await res.json().catch(() => ({}))) as any;
    const limits = Array.isArray(json?.data?.limits) ? json.data.limits : [];
    const quotas: QuotaRow[] = limits.map((l: any) =>
      pctRow(l.type || "limit", l.type === "five_hour" ? "Session (5h)" : l.type === "weekly" ? "Weekly (7d)" : l.type || "Limit", Number(l.percentUsed) || 0, isoReset(l.resetsAt))
    );
    return { plan: "ClinePass", quotas, quotaSupported: true };
  }

  if (providerId === "ollama") {
    const res = await fetch("https://ollama.com/api/usage", {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      return { plan: "Ollama Cloud", quotas: [], quotaSupported: true, message: `Ollama usage HTTP ${res.status}` };
    }
    const d = (await res.json().catch(() => ({}))) as any;
    const quotas: QuotaRow[] = [];
    for (const [k, label] of [
      ["session", "Session (5h)"],
      ["weekly", "Weekly (7d)"],
      ["monthly", "Monthly"],
    ] as const) {
      const ratio = d?.limits?.[k]?.usage;
      if (typeof ratio === "number") {
        quotas.push(pctRow(k, label, ratio * 100, null));
      }
    }
    return { plan: "Ollama Cloud", quotas, quotaSupported: true };
  }

  if (providerId === "opencode-go" || providerId === "opencode-zen") {
    const url =
      providerId === "opencode-go"
        ? "https://opencode.ai/inference/go/v1/usage"
        : "https://opencode.ai/zen/v1/usage";
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      return { plan: providerId, quotas: [], quotaSupported: true, message: `OpenCode usage HTTP ${res.status}` };
    }
    const d = (await res.json().catch(() => ({}))) as any;
    const quotas: QuotaRow[] = [];
    for (const [k, label] of [
      ["rolling", "Rolling"],
      ["weekly", "Weekly"],
      ["monthly", "Monthly"],
    ] as const) {
      const q = d?.usage?.[k];
      if (q && q.percent !== undefined) {
        quotas.push(pctRow(k, label, Number(q.percent) || 0, isoReset(q.resetsAt)));
      }
    }
    return { plan: providerId === "opencode-go" ? "OpenCode Go" : "OpenCode Zen", quotas, quotaSupported: true };
  }

  if (providerId === "synthetic") {
    const res = await fetch("https://api.synthetic.new/v2/quotas", {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      return { plan: "Synthetic", quotas: [], quotaSupported: true, message: `Synthetic usage HTTP ${res.status}` };
    }
    const d = (await res.json().catch(() => ({}))) as any;
    const quotas: QuotaRow[] = [];
    if (d.subscription?.limit > 0) {
      const total = Number(d.subscription.limit);
      const used = Number(d.subscription.requests) || 0;
      quotas.push({
        key: "subscription",
        name: "Subscription",
        used,
        total,
        remainingPercentage: Math.max(0, Math.round(((total - used) / total) * 100)),
        resetAt: isoReset(d.subscription.renewsAt),
      });
    }
    if (typeof d.planWeeklyLimit?.percentRemaining === "number") {
      quotas.push(
        pctRow("weekly", "Weekly Pool", 100 - d.planWeeklyLimit.percentRemaining, isoReset(d.planWeeklyLimit.nextRegenAt))
      );
    }
    return { plan: "Synthetic", quotas, quotaSupported: true };
  }

  if (providerId === "deeprelay") {
    const res = await fetch("https://api.deeprelay.ai/v1/billing/balance", {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      return { plan: "DeepRelay", quotas: [], quotaSupported: true, message: `DeepRelay balance HTTP ${res.status}` };
    }
    const d = (await res.json().catch(() => ({}))) as any;
    const dollars = Number(d.balance_dollars ?? (Number(d.balance_cents) || 0) / 100) || 0;
    return {
      plan: "DeepRelay",
      quotas: [
        {
          key: "balance",
          name: "Wallet Balance",
          used: 0,
          total: dollars,
          remainingPercentage: dollars > 0 ? 100 : 0,
          resetAt: null,
          isCreditBalance: true,
          currency: "USD",
        },
      ],
      quotaSupported: true,
    };
  }

  if (providerId === "vercel-ai-gateway") {
    const res = await fetch("https://ai-gateway.vercel.sh/v1/credits", {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      return { plan: "Vercel AI Gateway", quotas: [], quotaSupported: true, message: `Vercel credits HTTP ${res.status}` };
    }
    const d = (await res.json().catch(() => ({}))) as any;
    const bal = Number(d.balance) || 0;
    const used = Number(d.total_used) || 0;
    const total = bal + used;
    return {
      plan: "Vercel AI Gateway",
      quotas: [
        {
          key: "credits",
          name: "Credits ($)",
          used,
          total,
          remainingPercentage: total > 0 ? Math.round((bal / total) * 100) : 0,
          resetAt: null,
          unit: "USD",
        },
      ],
      quotaSupported: true,
    };
  }

  if (providerId === "commandcode") {
    const res = await fetch("https://api.commandcode.ai/alpha/whoami?limits=1", {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "User-Agent": "cli" },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      return { plan: "Command Code", quotas: [], quotaSupported: true, message: `Command Code HTTP ${res.status}` };
    }
    const who = (await res.json().catch(() => ({}))) as any;
    const orgId = who?.org?.id;
    const credRes = await fetch(
      `https://api.commandcode.ai/alpha/billing/credits${orgId ? `?orgId=${encodeURIComponent(orgId)}` : ""}`,
      { headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "User-Agent": "cli" }, signal: AbortSignal.timeout(8000) }
    );
    const cJson = (await credRes.json().catch(() => ({}))) as any;
    const c = cJson?.credits || {};
    const rem = (Number(c.monthlyCredits) || 0) + (Number(c.purchasedCredits) || 0) + (Number(c.freeCredits) || 0);
    return {
      plan: "Command Code",
      quotas: [
        {
          key: "credits",
          name: "Credits",
          used: 0,
          total: rem,
          remainingPercentage: rem > 0 ? 100 : 0,
          resetAt: null,
          isCreditBalance: true,
          currency: "USD",
        },
      ],
      quotaSupported: true,
    };
  }

  if (providerId === "codebuddy-cn" || providerId === "codebuddy-intl") {
    const url =
      providerId === "codebuddy-cn"
        ? "https://copilot.tencent.com/v2/billing/meter/get-user-resource"
        : "https://www.codebuddy.ai/v2/billing/meter/get-user-resource";
    const res = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      return { plan: providerId, quotas: [], quotaSupported: true, message: `CodeBuddy usage HTTP ${res.status}` };
    }
    const json = (await res.json().catch(() => ({}))) as any;
    const accounts = Array.isArray(json?.data?.Response?.Data?.Accounts) ? json.data.Response.Data.Accounts : [];
    const quotas: QuotaRow[] = accounts.slice(0, 6).map((acc: any, idx: number) => {
      const total = Number(acc.CycleCapacitySizePrecise ?? acc.CapacitySizePrecise ?? acc.CapacitySize ?? 0) || 0;
      const used = Number(acc.CycleCapacityUsedPrecise ?? acc.CapacityUsedPrecise ?? acc.CapacityUsed ?? 0) || 0;
      const rem = Math.max(0, total - used);
      return {
        key: `pkg_${idx}`,
        name: acc.PackageName || `Package ${idx + 1}`,
        used,
        total,
        remainingPercentage: total > 0 ? Math.round((rem / total) * 100) : 0,
        resetAt: isoReset(acc.CycleEndTime),
      };
    });
    return { plan: providerId, quotas, quotaSupported: true };
  }

  if (providerId === "grok-cli") {
    const res = await fetch("https://cli-chat-proxy.grok.com/v1/billing?format=credits", {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "User-Agent": "grok-shell/1.0.44 (linux; x86_64)",
        "x-xai-token-auth": "xai-grok-cli",
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      return { plan: "Grok Build", quotas: [], quotaSupported: true, message: `Grok CLI usage HTTP ${res.status}` };
    }
    const d = (await res.json().catch(() => ({}))) as any;
    const cfg = d?.config || {};
    const cap = Number(cfg.onDemandCap?.val ?? cfg.onDemandCap ?? 0) || 0;
    const used = Number(cfg.onDemandUsed?.val ?? cfg.onDemandUsed ?? 0) || 0;
    const prepaid = Number(cfg.prepaidBalance?.val ?? cfg.prepaidBalance ?? 0) || 0;
    const quotas: QuotaRow[] = [];
    if (cap > 0) {
      quotas.push({
        key: "ondemand",
        name: "On-Demand Cap",
        used,
        total: cap,
        remainingPercentage: Math.max(0, Math.round(((cap - used) / cap) * 100)),
        resetAt: isoReset(cfg.currentPeriod?.end || cfg.billingPeriodEnd),
      });
    }
    if (prepaid > 0) {
      quotas.push({
        key: "prepaid",
        name: "Prepaid Balance",
        used: 0,
        total: prepaid,
        remainingPercentage: 100,
        resetAt: null,
        isCreditBalance: true,
        currency: "USD",
      });
    }
    return { plan: "Grok Build", quotas, quotaSupported: true };
  }

  return null;
}
