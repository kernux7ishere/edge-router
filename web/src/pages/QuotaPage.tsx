import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  apiFetch,
  type ConnectionQuotaResult,
  type QuotaConnectionSummary,
  type QuotaConnectionsResponse,
  type QuotaRow,
  type UsageSummaryItem,
  type ApiKeyItem,
} from "@web/lib/api";
import { useI18n } from "@web/i18n";
import { useToast } from "@web/lib/toast";
import { readQuotaAutoRefresh, writeQuotaAutoRefresh } from "@web/lib/cliModels";
import Card from "@web/components/ui/Card";
import Badge from "@web/components/ui/Badge";
import Toggle from "@web/components/ui/Toggle";
import ProviderIcon from "@web/components/ui/ProviderIcon";

function formatCountdown(resetAt: string | null): string {
  if (!resetAt) return "-";
  const diffMs = new Date(resetAt).getTime() - Date.now();
  if (!Number.isFinite(diffMs) || diffMs <= 0) return "-";
  const totalMinutes = Math.ceil(diffMs / 60000);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const totalHours = Math.floor(totalMinutes / 60);
  const remMin = totalMinutes % 60;
  if (totalHours < 24) return `${totalHours}h ${remMin}m`;
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return `${days}d ${remHours}h ${remMin}m`;
}

function formatResetDisplay(resetAt: string | null): string | null {
  if (!resetAt) return null;
  const date = new Date(resetAt);
  if (!Number.isFinite(date.getTime())) return null;
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const tomorrow = new Date(today.getTime() + 86400000);
  const dayAfter = new Date(tomorrow.getTime() + 86400000);

  let dayStr = date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  if (date >= today && date < tomorrow) dayStr = "Today";
  else if (date >= tomorrow && date < dayAfter) dayStr = "Tomorrow";

  const timeStr = date.toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
  return `${dayStr}, ${timeStr}`;
}

function getQuotaColors(remainingPct: number, isCreditBalance?: boolean) {
  if (isCreditBalance) {
    return {
      dot: "bg-blue-500",
      bar: "bg-blue-500",
      barBg: "bg-blue-500/10",
      text: "text-blue-600 dark:text-blue-400",
    };
  }
  if (remainingPct > 70) {
    return {
      dot: "bg-green-500",
      bar: "bg-green-500",
      barBg: "bg-green-500/10",
      text: "text-green-600 dark:text-green-400",
    };
  }
  if (remainingPct >= 30) {
    return {
      dot: "bg-yellow-500",
      bar: "bg-yellow-500",
      barBg: "bg-yellow-500/10",
      text: "text-yellow-600 dark:text-yellow-400",
    };
  }
  return {
    dot: "bg-red-500",
    bar: "bg-red-500",
    barBg: "bg-red-500/10",
    text: "text-red-600 dark:text-red-400",
  };
}

function QuotaRowsTable({ quotas }: { quotas: QuotaRow[] }) {
  const { t } = useI18n();
  if (!quotas || quotas.length === 0) return null;

  return (
    <div className="space-y-1">
      <div className="text-[10px] text-text-muted px-1">
        {quotas.length} quota{quotas.length > 1 ? "s" : ""}
      </div>
      <div className="divide-y divide-border-subtle">
        {quotas.map((q) => {
          const colors = getQuotaColors(q.remainingPercentage, q.isCreditBalance);
          const countdown = formatCountdown(q.resetAt);
          const resetDisplay = formatResetDisplay(q.resetAt);

          return (
            <div
              key={q.key}
              className="flex items-center gap-2.5 py-2 px-1.5 hover:bg-surface-2/40 rounded-lg transition-colors"
            >
              <div className="flex items-center gap-1.5 w-36 min-w-0 shrink-0">
                <span className={`size-2 rounded-full shrink-0 ${colors.dot}`} />
                <span className="text-xs font-medium text-text-main truncate" title={q.name}>
                  {q.name}
                </span>
              </div>

              <div className="min-w-0 flex-1 space-y-1">
                {!q.unlimited && !q.isCreditBalance && (
                  <div className={`h-1.5 rounded-full overflow-hidden ${colors.barBg}`}>
                    <div
                      className={`h-full transition-all duration-300 ${colors.bar}`}
                      style={{ width: `${Math.max(0, Math.min(100, q.remainingPercentage))}%` }}
                    />
                  </div>
                )}
                <div className="flex items-center justify-between gap-1 text-[11px]">
                  <span className="text-text-muted truncate">
                    {q.unlimited
                      ? `${q.used.toLocaleString()} used · ${t("quota.unlimited")}`
                      : q.isCreditBalance
                        ? `Credit: ${q.total.toFixed(2)} ${q.currency || ""}`
                        : `${q.used.toLocaleString()} / ${q.total > 0 ? q.total.toLocaleString() : "∞"}${
                            q.unit ? ` ${q.unit}` : ""
                          }`}
                  </span>
                  {!q.isCreditBalance && (
                    <span className={`font-semibold shrink-0 ${colors.text}`}>
                      {q.unlimited ? t("quota.unlimited") : `${q.remainingPercentage}%`}
                    </span>
                  )}
                </div>
              </div>

              <div className="text-right shrink-0 min-w-[68px]">
                {countdown !== "-" ? (
                  <div className="text-[11px] font-medium text-text-main" title={resetDisplay || ""}>
                    {t("quota.resetsIn", { time: countdown })}
                  </div>
                ) : resetDisplay ? (
                  <div className="text-[11px] text-text-muted">{resetDisplay}</div>
                ) : (
                  <div className="text-[11px] text-text-muted italic">-</div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export default function QuotaPage() {
  const { t } = useI18n();
  const { notify } = useToast();

  const [connections, setConnections] = useState<QuotaConnectionSummary[]>([]);
  const [unsupportedConnections, setUnsupportedConnections] = useState<QuotaConnectionSummary[]>([]);
  const [quotaMap, setQuotaMap] = useState<Record<string, ConnectionQuotaResult>>({});
  const [loadingMap, setLoadingMap] = useState<Record<string, boolean>>({});
  const [keyItems, setKeyItems] = useState<ApiKeyItem[]>([]);
  const [usageSummaries, setUsageSummaries] = useState<UsageSummaryItem[]>([]);
  const [initialLoading, setInitialLoading] = useState(true);
  const [refreshingAll, setRefreshingAll] = useState(false);
  /** P1-13: the first load failed — show an error card, not an empty state. */
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadedOnce, setLoadedOnce] = useState(false);

  const [providerFilter, setProviderFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState<"all" | "active" | "disabled">("all");
  const [expiringFirst, setExpiringFirst] = useState(false);
  // P2-18: persisted (default on) so a reload keeps the admin's choice.
  const storage = useMemo(
    () => (typeof localStorage !== "undefined" ? localStorage : null),
    [],
  );
  const [autoRefresh, setAutoRefreshState] = useState(() => readQuotaAutoRefresh(storage));
  const setAutoRefresh = useCallback(
    (value: boolean) => {
      setAutoRefreshState(value);
      writeQuotaAutoRefresh(value, storage);
    },
    [storage],
  );
  const [countdown, setCountdown] = useState(60);

  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const fetchSingleQuota = useCallback(async (conn: QuotaConnectionSummary) => {
    setLoadingMap((prev) => ({ ...prev, [conn.connectionId]: true }));
    try {
      const res = await apiFetch<ConnectionQuotaResult & { ok: boolean }>("/api/admin/quotas/fetch", {
        method: "POST",
        body: JSON.stringify({
          provider: conn.provider,
          index: conn.index,
          id: conn.connectionId.split(":")[1],
        }),
      });
      setQuotaMap((prev) => ({ ...prev, [conn.connectionId]: res }));
    } catch (err: any) {
      setQuotaMap((prev) => ({
        ...prev,
        [conn.connectionId]: {
          connectionId: conn.connectionId,
          provider: conn.provider,
          quotas: [],
          quotaSupported: conn.quotaSupported,
          error: err.message || "Failed to fetch quota",
          fetchedAt: new Date().toISOString(),
        },
      }));
    } finally {
      setLoadingMap((prev) => ({ ...prev, [conn.connectionId]: false }));
    }
  }, []);

  /**
   * P1-12: `GET /api/admin/quotas` already live-probes every supported
   * connection and returns fresh `quotas` per connection, so the list load
   * must not fire a second upstream fetch per card. `fetchSingleQuota` is only
   * used by the per-card refresh button.
   */
  const loadAll = useCallback(async () => {
    setRefreshingAll(true);
    setCountdown(60);
    try {
      // P2-18: the three panels are independent; one failing endpoint must not
      // discard the others.
      const [quotasRes, keysRes, usageRes] = await Promise.allSettled([
        apiFetch<QuotaConnectionsResponse>("/api/admin/quotas"),
        apiFetch<{ keys: ApiKeyItem[] }>("/api/admin/virtual-keys"),
        apiFetch<{ summaries: UsageSummaryItem[] }>("/api/admin/usage"),
      ]);
      if (quotasRes.status === "fulfilled") {
        setConnections(quotasRes.value.connections || []);
        setUnsupportedConnections(quotasRes.value.unsupported || []);
        setLoadError(null);
        setLoadedOnce(true);
      } else {
        const message = quotasRes.reason?.message || "Failed to load quota tracker";
        setLoadError(message);
        notify("error", message);
      }
      if (keysRes.status === "fulfilled") setKeyItems(keysRes.value.keys || []);
      if (usageRes.status === "fulfilled") setUsageSummaries(usageRes.value.summaries || []);
    } finally {
      setInitialLoading(false);
      setRefreshingAll(false);
    }
  }, [notify]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  // P2-21: a single 60s timer drives both the refresh and the countdown;
  // while a refresh is in flight the countdown is hidden instead of ticking.
  useEffect(() => {
    if (!autoRefresh) {
      if (timerRef.current) clearInterval(timerRef.current);
      timerRef.current = null;
      setCountdown(60);
      return;
    }
    timerRef.current = setInterval(() => {
      if (document.hidden) return;
      setCountdown((prev) => {
        if (prev <= 1) {
          void loadAll();
          return 60;
        }
        return prev - 1;
      });
    }, 1000);
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
      timerRef.current = null;
    };
  }, [autoRefresh, loadAll]);

  const handleToggleConnection = async (conn: QuotaConnectionSummary, enabled: boolean) => {
    const credId = conn.connectionId.split(":")[1];
    try {
      await apiFetch(`/api/admin/providers/${encodeURIComponent(conn.provider)}/keys`, {
        method: "PATCH",
        body: JSON.stringify({ id: credId, index: conn.index, enabled }),
      });
      const patch = (prev: QuotaConnectionSummary[]) =>
        prev.map((c) => (c.connectionId === conn.connectionId ? { ...c, enabled } : c));
      setConnections(patch);
      setUnsupportedConnections(patch);
    } catch (err: any) {
      notify("error", err.message || "Failed to update connection");
    }
  };

  const providerOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of connections) {
      if (!map.has(c.provider)) map.set(c.provider, c.providerName);
    }
    return Array.from(map.entries()).map(([id, name]) => ({ id, name }));
  }, [connections]);

  const filtersActive = providerFilter !== "all" || statusFilter !== "all";

  const clearFilters = () => {
    setProviderFilter("all");
    setStatusFilter("all");
  };

  const visibleConnections = useMemo(() => {
    const filtered = connections.filter((c) => {
      if (providerFilter !== "all" && c.provider !== providerFilter) return false;
      if (statusFilter === "active" && !c.enabled) return false;
      if (statusFilter === "disabled" && c.enabled) return false;
      return true;
    });

    if (!expiringFirst) return filtered;

    const earliestReset = (connId: string) => {
      // Prefer a freshly fetched result, else the buckets the list already
      // carries (the API probes supported providers up front).
      const rows =
        quotaMap[connId]?.quotas ||
        connections.find((c) => c.connectionId === connId)?.quotas ||
        [];
      const times = rows
        .map((r) => (r.resetAt ? new Date(r.resetAt).getTime() : Number.POSITIVE_INFINITY))
        .filter((ms) => Number.isFinite(ms));
      return times.length > 0 ? Math.min(...times) : Number.POSITIVE_INFINITY;
    };

    return filtered.toSorted((a, b) => earliestReset(a.connectionId) - earliestReset(b.connectionId));
  }, [connections, providerFilter, statusFilter, expiringFirst, quotaMap]);

  const visibleUnsupported = useMemo(() => {
    return unsupportedConnections.filter((c) => {
      if (providerFilter !== "all" && c.provider !== providerFilter) return false;
      if (statusFilter === "active" && !c.enabled) return false;
      if (statusFilter === "disabled" && c.enabled) return false;
      return true;
    });
  }, [unsupportedConnections, providerFilter, statusFilter]);

  const budgetedKeys = useMemo(
    () => keyItems.filter((vk) => vk.dailyBudgetUsd || vk.monthlyBudgetUsd),
    [keyItems]
  );

  if (initialLoading) {
    return <div className="py-12 text-center text-sm text-text-muted">{t("common.loading")}</div>;
  }

  return (
    <div className="flex flex-col gap-6">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={providerFilter}
            onChange={(e) => setProviderFilter(e.target.value)}
            className="h-8 rounded-lg border border-border bg-surface px-2.5 text-xs text-text-main focus:outline-none focus:ring-2 focus:ring-brand-500/30"
          >
            <option value="all">{t("quota.allProviders")}</option>
            {providerOptions.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>

          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as "all" | "active" | "disabled")}
            className="h-8 rounded-lg border border-border bg-surface px-2.5 text-xs text-text-main focus:outline-none focus:ring-2 focus:ring-brand-500/30"
          >
            <option value="all">{t("quota.allAccounts")}</option>
            <option value="active">{t("quota.activeOnly")}</option>
            <option value="disabled">{t("quota.disabledOnly")}</option>
          </select>

          <button
            type="button"
            onClick={() => setExpiringFirst((prev) => !prev)}
            className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors cursor-pointer ${
              expiringFirst
                ? "border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-400"
                : "border-border bg-surface text-text-main hover:bg-surface-2"
            }`}
          >
            <span className="material-symbols-outlined text-[15px]">hourglass_top</span>
            <span>{t("quota.expiringFirst")}</span>
          </button>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setAutoRefresh(!autoRefresh)}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-surface px-2.5 text-xs font-medium text-text-main hover:bg-surface-2 transition-colors cursor-pointer"
          >
            <span
              className={`material-symbols-outlined text-[16px] ${
                autoRefresh ? "text-primary" : "text-text-muted"
              }`}
            >
              {autoRefresh ? "toggle_on" : "toggle_off"}
            </span>
            <span>{t("quota.autoRefresh")}</span>
            {autoRefresh && !refreshingAll && (
              <span className="text-[10px] text-text-muted tabular-nums">({countdown}s)</span>
            )}
          </button>

          <button
            type="button"
            onClick={() => void loadAll()}
            disabled={refreshingAll}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-surface px-2.5 text-xs font-medium text-text-main hover:bg-surface-2 transition-colors cursor-pointer disabled:opacity-50"
            title={t("quota.refreshAll")}
          >
            <span
              className={`material-symbols-outlined text-[16px] ${
                refreshingAll ? "animate-spin" : ""
              }`}
            >
              refresh
            </span>
            <span className="hidden sm:inline">{t("quota.refreshAll")}</span>
          </button>
        </div>
      </div>

      {/* Connection Quota Cards */}
      {loadError && !loadedOnce && connections.length === 0 ? (
        // P1-13: a failed first load is an error, not "no connections".
        <Card padding="lg">
          <div className="text-center py-10 flex flex-col items-center gap-3">
            <span className="material-symbols-outlined text-[48px] text-red-500/60">error</span>
            <h3 className="text-base font-semibold text-text-main">{t("quota.loadFailedTitle")}</h3>
            <p className="text-xs text-red-600 dark:text-red-400 max-w-md mx-auto break-words">
              {loadError}
            </p>
            <button
              type="button"
              onClick={() => {
                setInitialLoading(true);
                void loadAll();
              }}
              disabled={refreshingAll}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-surface px-3 text-xs font-medium text-text-main hover:bg-surface-2 transition-colors cursor-pointer disabled:opacity-50"
            >
              <span className="material-symbols-outlined text-[16px]">refresh</span>
              {t("common.retry")}
            </button>
          </div>
        </Card>
      ) : visibleConnections.length === 0 && connections.length > 0 && filtersActive ? (
        // P1-13: filters hide everything — say so and offer to clear them.
        <Card padding="lg">
          <div className="text-center py-10 flex flex-col items-center gap-3">
            <span className="material-symbols-outlined text-[48px] text-text-muted opacity-30">
              filter_alt_off
            </span>
            <h3 className="text-base font-semibold text-text-main">
              {t("quota.noMatchesTitle")}
            </h3>
            <p className="mt-1 text-xs text-text-muted max-w-md mx-auto">
              {t("quota.noMatchesDesc")}
            </p>
            <button
              type="button"
              onClick={clearFilters}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-surface px-3 text-xs font-medium text-text-main hover:bg-surface-2 transition-colors cursor-pointer"
            >
              <span className="material-symbols-outlined text-[16px]">filter_alt_off</span>
              {t("quota.clearFilters")}
            </button>
          </div>
        </Card>
      ) : visibleConnections.length === 0 && connections.length > 0 ? (
        // Only connections that never returned quota buckets exist: not empty.
        <Card padding="lg">
          <div className="text-center py-10">
            <span className="material-symbols-outlined text-[48px] text-text-muted opacity-30">
              data_usage
            </span>
            <h3 className="mt-3 text-base font-semibold text-text-main">
              {t("quota.noQuotaDataTitle")}
            </h3>
            <p className="mt-1 text-xs text-text-muted max-w-md mx-auto">
              {t("quota.noQuotaProviders")}
            </p>
          </div>
        </Card>
      ) : visibleConnections.length === 0 ? (
        <Card padding="lg">
          <div className="text-center py-10">
            <span className="material-symbols-outlined text-[48px] text-text-muted opacity-30">
              data_usage
            </span>
            <h3 className="mt-3 text-base font-semibold text-text-main">
              {t("quota.noConnections")}
            </h3>
            <p className="mt-1 text-xs text-text-muted max-w-md mx-auto">
              {t("quota.noConnectionsDesc")}
            </p>
            {visibleUnsupported.length > 0 && (
              <p className="mt-1 text-xs text-text-muted max-w-md mx-auto">
                {t("quota.noQuotaProviders")}
              </p>
            )}
          </div>
        </Card>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {visibleConnections.map((conn) => {
            // The list response already carries the last fetched buckets.
            const result =
              quotaMap[conn.connectionId] ||
              (conn.quotas?.length
                ? ({ ...conn, quotas: conn.quotas, fetchedAt: "" } as ConnectionQuotaResult)
                : undefined);
            const isLoading = Boolean(loadingMap[conn.connectionId]);

            return (
              <Card
                key={conn.connectionId}
                padding="none"
                className={conn.enabled ? "" : "opacity-60"}
              >
                <div className="px-4 py-3 border-b border-border-subtle flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <ProviderIcon providerId={conn.provider} size={32} />
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <h3 className="text-sm font-semibold text-text-main truncate">
                          {conn.providerName}
                        </h3>
                        {result?.plan && (
                          <Badge variant="primary" size="sm">
                            {result.plan}
                          </Badge>
                        )}
                        <span className="text-[11px] font-mono text-text-muted">
                          #{conn.priority}
                        </span>
                      </div>
                      <p className="text-xs text-text-muted truncate">
                        {conn.name}
                        {conn.email && conn.email !== conn.name ? ` · ${conn.email}` : ""}
                        {` · ${conn.maskedKey}`}
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => fetchSingleQuota(conn)}
                      disabled={isLoading}
                      className="p-1.5 rounded-lg text-text-muted hover:text-primary hover:bg-surface-2 transition-colors cursor-pointer disabled:opacity-50"
                      title={t("common.refresh")}
                    >
                      <span
                        className={`material-symbols-outlined text-[18px] ${
                          isLoading ? "animate-spin" : ""
                        }`}
                      >
                        refresh
                      </span>
                    </button>
                    <Toggle
                      size="sm"
                      checked={conn.enabled}
                      onChange={(val) => handleToggleConnection(conn, val)}
                    />
                  </div>
                </div>

                <div className="p-3">
                  {isLoading && !result ? (
                    <div className="py-6 text-center text-text-muted">
                      <span className="material-symbols-outlined text-[24px] animate-spin">
                        progress_activity
                      </span>
                    </div>
                  ) : result?.error ? (
                    <div className="p-3 rounded-lg bg-red-500/10 border border-red-500/20 text-xs text-red-600 dark:text-red-400 flex items-start gap-2">
                      <span className="material-symbols-outlined text-[16px] shrink-0">error</span>
                      <span className="break-words">{result.error}</span>
                    </div>
                  ) : result?.quotas && result.quotas.length > 0 ? (
                    <QuotaRowsTable quotas={result.quotas} />
                  ) : (
                    <div className="py-4 text-center text-xs text-text-muted">
                      {result?.message || t("quota.noQuotas")}
                    </div>
                  )}
                </div>
              </Card>
            );
          })}
        </div>
      )}

      {/* Connected providers without quota data (visible with status message) */}
      {visibleUnsupported.length > 0 && (
        <details open className="group rounded-xl border border-border bg-surface">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-4 py-3 text-sm font-medium text-text-main select-none [&::-webkit-details-marker]:hidden">
            <span className="min-w-0 truncate">
              {t("quota.unsupportedTitle", { count: visibleUnsupported.length })}
            </span>
            <span
              className="material-symbols-outlined shrink-0 text-[18px] text-text-muted transition-transform group-open:rotate-180"
              aria-hidden="true"
            >
              expand_more
            </span>
          </summary>
          <div className="border-t border-border-subtle px-4 py-3">
            <p className="mb-2 text-xs text-text-muted">{t("quota.unsupportedDesc")}</p>
            <ul className="divide-y divide-border-subtle">
              {visibleUnsupported.map((conn) => {
                const detail = conn.error || conn.message;
                return (
                  <li
                    key={conn.connectionId}
                    className={`flex flex-col gap-1 py-2 px-1.5 rounded-lg transition-colors hover:bg-surface-2/40 ${
                      conn.enabled ? "" : "opacity-60"
                    }`}
                  >
                    <div className="flex items-center gap-2">
                      <ProviderIcon providerId={conn.provider} size={20} />
                      <span className="text-xs font-medium text-text-main truncate min-w-0">
                        {conn.providerName}
                      </span>
                      <span className="text-xs text-text-muted truncate min-w-0 flex-1">
                        {conn.name}
                        {conn.email && conn.email !== conn.name ? ` · ${conn.email}` : ""}
                        {` · ${conn.maskedKey}`}
                      </span>
                      <span className="text-[10px] font-mono text-text-muted shrink-0">
                        #{conn.priority}
                      </span>
                      <Badge variant={conn.enabled ? "success" : "default"} size="sm">
                        {conn.enabled ? t("quota.activeOnly") : t("quota.disabledOnly")}
                      </Badge>
                    </div>
                    {detail && (
                      <p
                        className={`pl-7 text-[11px] break-words ${
                          conn.error
                            ? "text-red-600 dark:text-red-400"
                            : "text-text-muted"
                        }`}
                      >
                        {detail}
                      </p>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        </details>
      )}

      {/* API Key Budgets */}
      {budgetedKeys.length > 0 && (
        <Card
          title={t("quota.apiKeyBudgets")}
          subtitle={t("quota.apiKeyBudgetsDesc")}
          icon="account_balance_wallet"
        >
          <div className="divide-y divide-border-subtle">
            {budgetedKeys.map((vk) => {
              const summary = usageSummaries.find((s) => s.id === vk.id);
              const dailySpent = summary?.daily?.estimatedCostUsd || 0;
              const monthlySpent = summary?.monthly?.estimatedCostUsd || 0;
              const dailyPct = vk.dailyBudgetUsd
                ? Math.min(100, Math.round((dailySpent / vk.dailyBudgetUsd) * 100))
                : 0;
              const monthlyPct = vk.monthlyBudgetUsd
                ? Math.min(100, Math.round((monthlySpent / vk.monthlyBudgetUsd) * 100))
                : 0;

              return (
                <div key={vk.id} className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-sm font-semibold text-text-main">{vk.name}</span>
                      <code className="text-xs font-mono text-text-muted">{vk.keyPreview}</code>
                      {vk.rpmLimit ? (
                        <Badge variant="default" size="sm">
                          {vk.rpmLimit} RPM
                        </Badge>
                      ) : null}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-4">
                    {vk.dailyBudgetUsd ? (
                      <div className="w-44 space-y-1">
                        <div className="flex justify-between text-xs">
                          <span className="text-text-muted">{t("usage.daily")}</span>
                          <span className="font-mono text-text-main">
                            ${dailySpent.toFixed(4)} / ${vk.dailyBudgetUsd.toFixed(2)}
                          </span>
                        </div>
                        <div className="h-1.5 rounded-full bg-surface-2 overflow-hidden">
                          <div
                            className={`h-full ${
                              dailyPct >= 90 ? "bg-red-500" : dailyPct >= 70 ? "bg-yellow-500" : "bg-green-500"
                            }`}
                            style={{ width: `${dailyPct}%` }}
                          />
                        </div>
                      </div>
                    ) : null}

                    {vk.monthlyBudgetUsd ? (
                      <div className="w-44 space-y-1">
                        <div className="flex justify-between text-xs">
                          <span className="text-text-muted">{t("usage.monthly")}</span>
                          <span className="font-mono text-text-main">
                            ${monthlySpent.toFixed(4)} / ${vk.monthlyBudgetUsd.toFixed(2)}
                          </span>
                        </div>
                        <div className="h-1.5 rounded-full bg-surface-2 overflow-hidden">
                          <div
                            className={`h-full ${
                              monthlyPct >= 90 ? "bg-red-500" : monthlyPct >= 70 ? "bg-yellow-500" : "bg-green-500"
                            }`}
                            style={{ width: `${monthlyPct}%` }}
                          />
                        </div>
                      </div>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        </Card>
      )}
    </div>
  );
}
