import { useEffect, useState } from "react";
import { apiFetch, type CircuitItem, type UsageSummaryItem } from "@web/lib/api";
import { useI18n } from "@web/i18n";
import { useToast } from "@web/lib/toast";
import Card from "@web/components/ui/Card";
import Badge from "@web/components/ui/Badge";
import Button from "@web/components/ui/Button";
import Toggle from "@web/components/ui/Toggle";
import SegmentedControl from "@web/components/ui/SegmentedControl";
import ProviderIcon from "@web/components/ui/ProviderIcon";

const fmt = (n: number) => new Intl.NumberFormat().format(n || 0);
const fmtCost = (n: number) => `$${(n || 0).toFixed(4)}`;

export default function UsagePage() {
  const { t } = useI18n();
  const { notify } = useToast();

  const [summaries, setSummaries] = useState<UsageSummaryItem[]>([]);
  const [circuits, setCircuits] = useState<CircuitItem[]>([]);
  const [circuitsGlobalEnabled, setCircuitsGlobalEnabled] = useState(true);
  const [period, setPeriod] = useState<"daily" | "monthly">("monthly");
  const [loading, setLoading] = useState(true);
  /** True once a load has applied at least one section (P2-15). */
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [resetting, setResetting] = useState<string | null>(null);

  const loadData = async () => {
    setLoading(true);
    // P2-18: usage and circuits load independently; a failing endpoint keeps
    // the other half on screen instead of blanking both.
    try {
      const [usageRes, circuitsRes] = await Promise.allSettled([
        apiFetch<{ summaries: UsageSummaryItem[] }>("/api/admin/usage"),
        apiFetch<{ globalEnabled?: boolean; circuits: CircuitItem[] }>("/api/admin/circuits"),
      ]);
      if (usageRes.status === "fulfilled") {
        setSummaries(usageRes.value.summaries || []);
        setLoadedOnce(true);
      } else {
        notify("error", usageRes.reason?.message || "Failed to load usage");
      }
      if (circuitsRes.status === "fulfilled") {
        setCircuits(circuitsRes.value.circuits || []);
        setCircuitsGlobalEnabled(circuitsRes.value.globalEnabled !== false);
        setLoadedOnce(true);
      } else {
        notify("error", circuitsRes.reason?.message || "Failed to load circuits");
      }
    } finally {
      setLoading(false);
    }
  };

  /** P2-15: first paint must not show a fake "0 / $0.0000". */
  const firstLoad = loading && !loadedOnce;

  useEffect(() => {
    loadData();
  }, []);

  const handleToggleGlobalCircuit = async (enabled: boolean) => {
    try {
      const res = await apiFetch<{ ok: boolean; globalEnabled: boolean }>("/api/admin/circuits/toggle", {
        method: "POST",
        body: JSON.stringify({ enabled }),
      });
      setCircuitsGlobalEnabled(res.globalEnabled);
      await loadData();
      notify("success", res.globalEnabled ? t("usage.circuitsEnabled") : t("usage.circuitsDisabled"));
    } catch (err: any) {
      notify("error", err.message || "Failed to toggle circuit breakers");
    }
  };

  const handleToggleProviderCircuit = async (provider: string, enabled: boolean) => {
    try {
      const updated = await apiFetch<CircuitItem & { ok: boolean }>(
        `/api/admin/circuits/${encodeURIComponent(provider)}/toggle`,
        {
          method: "POST",
          body: JSON.stringify({ enabled }),
        }
      );
      setCircuits((prev) =>
        prev.map((c) =>
          c.provider === provider
            ? {
                provider,
                enabled: updated.enabled,
                state: updated.state,
                failures: updated.failures,
                trippedAt: updated.trippedAt,
              }
            : c
        )
      );
    } catch (err: any) {
      notify("error", err.message || "Failed to toggle provider circuit");
    }
  };

  const handleResetCircuit = async (provider: string) => {
    setResetting(provider);
    try {
      const updated = await apiFetch<CircuitItem & { ok: boolean }>(
        `/api/admin/circuits/${encodeURIComponent(provider)}/reset`,
        { method: "POST" }
      );
      setCircuits((prev) =>
        prev.map((c) =>
          c.provider === provider
            ? {
                ...c,
                provider,
                state: updated.state,
                failures: updated.failures,
                trippedAt: updated.trippedAt,
              }
            : c
        )
      );
      notify("success", `Circuit reset for ${provider}`);
    } catch (err: any) {
      notify("error", err.message || "Failed to reset circuit");
    } finally {
      setResetting(null);
    }
  };

  const totals = summaries.reduce(
    (acc, item) => {
      const rec = period === "daily" ? item.daily : item.monthly;
      if (rec) {
        acc.requests += rec.requestCount || 0;
        acc.prompt += rec.promptTokens || 0;
        acc.completion += rec.completionTokens || 0;
        acc.cost += rec.estimatedCostUsd || 0;
      }
      return acc;
    },
    { requests: 0, prompt: 0, completion: 0, cost: 0 }
  );

  // Only claim a healthy circuit count when breakers are actually running;
  // with the master switch off every breaker reads "disabled".
  const activeCircuits = circuits.filter((c) => c.enabled !== false);
  const healthyCount = activeCircuits.filter((c) => c.state === "closed").length;

  // P2-20: the buckets reset at UTC midnight, so the labels must say UTC
  // instead of "Daily" (which reads as the viewer's local midnight).
  const rangeLabel = period === "daily" ? t("usage.dailyUtc") : t("usage.monthlyUtc");

  return (
    <div className="flex flex-col gap-6">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <SegmentedControl
          options={[
            { value: "daily", label: t("usage.dailyUtc") },
            { value: "monthly", label: t("usage.monthlyUtc") },
          ]}
          value={period}
          onChange={(v) => setPeriod(v as "daily" | "monthly")}
          size="sm"
        />
        <Button size="sm" variant="secondary" icon="refresh" onClick={loadData} loading={loading}>
          {t("common.refresh")}
        </Button>
      </div>

      {/* Overview Cards — P2-15: skeleton on first paint, never a fake 0. */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 sm:gap-4" aria-busy={firstLoad}>
        {firstLoad ? (
          Array.from({ length: 5 }, (_, i) => (
            <Card key={i} className="flex flex-col items-center gap-2 px-4 py-4">
              <span className="h-3 w-24 rounded bg-surface-2 animate-pulse" />
              <span className="h-6 w-14 rounded bg-surface-2 animate-pulse" />
            </Card>
          ))
        ) : (
          <>
          <Card className="flex flex-col items-center text-center gap-1 px-4 py-4">
            <span className="text-text-muted text-xs uppercase font-semibold">
              {t("usage.totalRequestsRange", { range: rangeLabel })}
            </span>
            <span className="text-xl font-bold text-text-main">{fmt(totals.requests)}</span>
          </Card>
          <Card className="flex flex-col items-center text-center gap-1 px-4 py-4">
            <span className="text-text-muted text-xs uppercase font-semibold">{t("usage.inputTokens")}</span>
            <span className="text-xl font-bold text-primary">{fmt(totals.prompt)}</span>
          </Card>
          <Card className="flex flex-col items-center text-center gap-1 px-4 py-4">
            <span className="text-text-muted text-xs uppercase font-semibold">{t("usage.outputTokens")}</span>
            <span className="text-xl font-bold text-green-600 dark:text-green-400">{fmt(totals.completion)}</span>
          </Card>
          <Card className="flex flex-col items-center text-center gap-1 px-4 py-4">
            <span className="text-text-muted text-xs uppercase font-semibold">
              {t("usage.estCostRange", { range: rangeLabel })}
            </span>
            <span className="text-xl font-bold text-amber-600 dark:text-amber-400">{fmtCost(totals.cost)}</span>
          </Card>
          <Card className="flex flex-col items-center text-center gap-1 px-4 py-4">
            <span className="text-text-muted text-xs uppercase font-semibold">
              {circuitsGlobalEnabled ? t("usage.healthyCircuits") : t("usage.circuitsTitle")}
            </span>
            {circuitsGlobalEnabled ? (
              <span className="text-xl font-bold text-text-main">
                {healthyCount} / {activeCircuits.length}
              </span>
            ) : (
              <span className="text-xl font-bold text-text-muted">{t("common.disabled")}</span>
            )}
          </Card>
          </>
        )}
      </div>

      {/* Usage by Key */}
      <Card title={t("usage.principalBreakdown")} icon="bar_chart">
        <div className="overflow-x-auto">
          <table className="w-full text-sm border-collapse">
            <thead>
              <tr className="border-b border-border-subtle text-left text-xs uppercase text-text-muted">
                <th className="py-2.5 pr-4">Key</th>
                <th className="py-2.5 px-3 text-right">Requests</th>
                <th className="py-2.5 px-3 text-right">Input</th>
                <th className="py-2.5 px-3 text-right">Output</th>
                <th className="py-2.5 pl-3 text-right">Est. Cost</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-subtle">
              {firstLoad && (
                <tr>
                  <td colSpan={5} className="py-6 text-center text-xs text-text-muted">
                    {t("common.loading")}
                  </td>
                </tr>
              )}
              {/* P2-16: an empty table must say so, not render a bare header. */}
              {!firstLoad && summaries.length === 0 && (
                <tr>
                  <td colSpan={5} className="py-6 text-center text-xs text-text-muted">
                    {t("usage.noUsageYet")}
                  </td>
                </tr>
              )}
              {summaries.map((s) => {
                const rec = period === "daily" ? s.daily : s.monthly;
                return (
                  <tr key={s.id} className="hover:bg-surface-2/40 transition-colors">
                    <td className="py-3 pr-4">
                      <div className="font-medium text-text-main">{s.name}</div>
                      <div className="text-xs font-mono text-text-muted">{s.keyPreview}</div>
                    </td>
                    <td className="py-3 px-3 text-right font-mono">{fmt(rec?.requestCount || 0)}</td>
                    <td className="py-3 px-3 text-right font-mono text-primary">{fmt(rec?.promptTokens || 0)}</td>
                    <td className="py-3 px-3 text-right font-mono text-green-600 dark:text-green-400">
                      {fmt(rec?.completionTokens || 0)}
                    </td>
                    <td className="py-3 pl-3 text-right font-mono">{fmtCost(rec?.estimatedCostUsd || 0)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Card>

      {/* Circuit Breakers */}
      <Card
        title={t("usage.circuitsTitle")}
        subtitle={t("usage.circuitsDesc")}
        icon="electric_bolt"
        action={
          <Toggle
            size="sm"
            checked={circuitsGlobalEnabled}
            label={circuitsGlobalEnabled ? t("usage.circuitsEnabled") : t("usage.circuitsDisabled")}
            onChange={handleToggleGlobalCircuit}
          />
        }
      >
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
          {firstLoad && (
            <div className="py-6 text-center text-xs text-text-muted col-span-full">
              {t("common.loading")}
            </div>
          )}
          {!firstLoad && circuits.length === 0 && (
            <div className="py-6 text-center text-xs text-text-muted col-span-full">
              {t("usage.noCircuits")}
            </div>
          )}
          {circuits.map((c) => {
            const isCircuitActive = circuitsGlobalEnabled && c.enabled !== false;
            const variant = !isCircuitActive
              ? "default"
              : c.state === "closed"
                ? "success"
                : c.state === "half-open"
                  ? "warning"
                  : "error";
            return (
              <div
                key={c.provider}
                className={`flex items-center justify-between gap-3 p-3 rounded-xl border border-border-subtle bg-bg ${
                  isCircuitActive ? "" : "opacity-60"
                }`}
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <ProviderIcon providerId={c.provider} size={28} />
                  <div className="min-w-0">
                    <div className="text-sm font-semibold text-text-main truncate">{c.provider}</div>
                    <div className="text-xs text-text-muted">Failures: {c.failures}</div>
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <Badge variant={variant} size="sm" dot>
                    {isCircuitActive ? c.state : t("common.disabled")}
                  </Badge>
                  {isCircuitActive && (c.state !== "closed" || c.failures > 0) && (
                    <Button
                      size="xs"
                      variant="ghost"
                      loading={resetting === c.provider}
                      onClick={() => handleResetCircuit(c.provider)}
                    >
                      {t("usage.resetCircuit")}
                    </Button>
                  )}
                  <Toggle
                    size="sm"
                    checked={c.enabled !== false}
                    disabled={!circuitsGlobalEnabled}
                    onChange={(val) => handleToggleProviderCircuit(c.provider, val)}
                  />
                </div>
              </div>
            );
          })}
        </div>
      </Card>
    </div>
  );
}
