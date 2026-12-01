import type { EnvBindings } from "@/types/provider";
import { getValidProviderAccessToken, parseStoredOAuthCredential } from "@/oauth/config";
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

  if (providerId === "glm") {
    const res = await fetch("https://api.z.ai/api/monitor/usage/quota/limit", {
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

  return null;
}
