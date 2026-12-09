import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  apiFetch,
  type AdminConfigResponse,
  type AntigravityStatusResponse,
  type ProviderItem,
} from "@web/lib/api";
import { useI18n } from "@web/i18n";
import { useToast } from "@web/lib/toast";
import Card from "@web/components/ui/Card";
import Button from "@web/components/ui/Button";
import Input from "@web/components/ui/Input";
import Badge from "@web/components/ui/Badge";
import ErrorDetail from "@web/components/ui/ErrorDetail";
import { loadStoredModelTests } from "@web/lib/api";
import Toggle from "@web/components/ui/Toggle";
import SegmentedControl from "@web/components/ui/SegmentedControl";
import ProviderIcon from "@web/components/ui/ProviderIcon";
import AddCompatibleModal from "@web/components/providers/AddCompatibleModal";
import { isProviderDead } from "@web/lib/credentialHealth";
import {
  DEFAULT_PROVIDERS_LIST_STATE,
  readProvidersListState,
  readProvidersScrollTop,
  writeProvidersListState,
  writeProvidersScrollTop,
  type ProvidersCategoryFilter,
  type ProvidersStatusFilter,
} from "@web/lib/providersListState";

type CategoryFilter = ProvidersCategoryFilter;
type StatusFilter = ProvidersStatusFilter;

function getSessionStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

function isProviderKeyless(p: ProviderItem): boolean {
  if (typeof p.requiresKey === "boolean") return !p.requiresKey;
  return p.id === "cloudflare-ai" || p.id === "pollinations";
}

type ProviderRole = "search" | "fetch";

function isSearchFetchProvider(p: ProviderItem): boolean {
  return p.category === "search" || p.category === "fetch";
}

/** All roles a provider serves. Search & fetch use the `roles` array; a
 *  legacy single `category` is used as a fallback. */
function getProviderRoles(p: ProviderItem): ProviderRole[] {
  if (Array.isArray(p.roles) && p.roles.length > 0) return p.roles;
  if (p.category === "search" || p.category === "fetch") return [p.category];
  return [];
}

function getProviderCategory(
  p: ProviderItem
): "oauth" | "apikey" | "keyless" | "custom" | "search" | "fetch" {
  // Search & fetch providers live in one merged section; roles decide badges.
  if (isSearchFetchProvider(p)) return getProviderRoles(p)[0] === "fetch" ? "fetch" : "search";
  if (!p.isBuiltIn) return "custom";
  if (p.authType === "oauth" || p.hasOAuth) return "oauth";
  if (p.authType === "native-binding") return "keyless";
  return "apikey";
}

export default function ProvidersPage({
  onSelectProvider,
  onConfigLoaded,
}: {
  onSelectProvider: (providerId: string) => void;
  onConfigLoaded?: (cfg: AdminConfigResponse) => void;
}) {
  const { t } = useI18n();
  const { notify } = useToast();

  const [config, setConfig] = useState<AdminConfigResponse | null>(null);
  const [agyStatus, setAgyStatus] = useState<AntigravityStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Restore the list UI state that was saved before opening a provider detail.
  const [initialListState] = useState(() => {
    const storage = getSessionStorage();
    return storage ? readProvidersListState(storage) : { ...DEFAULT_PROVIDERS_LIST_STATE };
  });
  const [search, setSearch] = useState(initialListState.search);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>(initialListState.statusFilter);
  /** Last non-fatal error (sync, load): rendered with the shared block. */
  const [syncError, setSyncError] = useState<import("@web/components/ui/ErrorDetail").ErrorDetailValue | null>(null);
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>(
    initialListState.categoryFilter
  );
  const [compatibleVariant, setCompatibleVariant] = useState<"openai" | "anthropic" | null>(null);
  /** `null` = idle, otherwise the number of models compiled so far. */
  const [syncingAll, setSyncingAll] = useState<number | null>(null);

  const pageRef = useRef<HTMLDivElement | null>(null);
  const scrollRestoredRef = useRef(false);

  const getScrollRoot = () =>
    pageRef.current?.closest<HTMLElement>("[data-scroll-root]") ?? null;

  // Keep the filters in sync with sessionStorage so a remount (back from a
  // provider detail) can restore them.
  useEffect(() => {
    const storage = getSessionStorage();
    if (!storage) return;
    writeProvidersListState(storage, { search, categoryFilter, statusFilter });
  }, [search, categoryFilter, statusFilter]);

  // Restore the scroll offset once the provider list has rendered, then track
  // it. The listener is only attached after the restore so the programmatic
  // scrollTop assignment cannot overwrite the saved value. A layout effect
  // avoids a visible jump from the top of the list.
  useLayoutEffect(() => {
    if (loading) return;
    const root = getScrollRoot();
    if (!root) return;
    if (!scrollRestoredRef.current) {
      scrollRestoredRef.current = true;
      const storage = getSessionStorage();
      const savedTop = storage ? readProvidersScrollTop(storage) : 0;
      if (savedTop > 0) root.scrollTop = savedTop;
    }
    const onScroll = () => {
      const storage = getSessionStorage();
      if (storage) writeProvidersScrollTop(storage, root.scrollTop);
    };
    root.addEventListener("scroll", onScroll, { passive: true });
    return () => root.removeEventListener("scroll", onScroll);
  }, [loading]);

  const loadAll = async () => {
    setLoadError(null);
    try {
      const [cfgRes, agyRes] = await Promise.all([
        apiFetch<AdminConfigResponse>("/api/admin/config"),
        apiFetch<AntigravityStatusResponse>("/api/admin/antigravity/status"),
      ]);
      setConfig(cfgRes);
      setAgyStatus(agyRes);
      onConfigLoaded?.(cfgRes);
    } catch (err: any) {
      setLoadError(err?.message || "Failed to load providers");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadAll();
  }, []);

  /**
   * Compiles every built-in model by looping the cursor. The last page sets
   * `model:synced`, which switches `/v1/models` to the compiled lists.
   */
  const handleSyncAllRoutes = async () => {
    setSyncingAll(0);
    try {
      let cursor: number | undefined;
      let processed = 0;
      // A hard stop keeps a stuck cursor from looping forever (Free CPU budget).
      const limit = 500;
      let page = 0;
      let lastCursor: number | null = null;
      for (; page < limit; page++) {
        const res: { ok: boolean; processed: number; nextCursor: number | null; error?: string } =
          await apiFetch("/api/admin/models/sync", {
            method: "POST",
            body: JSON.stringify(cursor === undefined ? {} : { cursor }),
          });
        if (!res.ok) throw new Error(res.error || "Route sync failed");
        processed += res.processed || 0;
        lastCursor = res.nextCursor;
        setSyncingAll(processed);
        if (res.nextCursor === null) break;
        cursor = res.nextCursor;
      }
      if (lastCursor !== null) {
        // Stopped at the iteration guard with work left: not a success.
        notify(
          "warning",
          t("providers.syncRoutesPartial", {
            count: processed,
            remaining: Number.isFinite(lastCursor as number) ? String(lastCursor) : "?",
          }),
        );
      } else {
        notify("success", `Synced ${processed} model(s)`);
      }
      await loadAll();
    } catch (err: any) {
      // Observable, not swallowed: the failure is recorded and rendered with
      // the shared error block (status + classification + raw body).
      setSyncError({
        status: typeof err?.status === "number" ? err.status : undefined,
        classification: err?.classification,
        retryable: err?.retryable,
        message: err?.message || "Route sync failed",
        upstream: err?.upstream,
        at: Date.now(),
      });
      notify("error", err.message || "Route sync failed");
    } finally {
      setSyncingAll(null);
    }
  };

  const handleToggleProvider = async (provider: ProviderItem, enabled: boolean) => {
  // Optimistic: flip the UI immediately, revert only if the request fails.
  const patch = (next: boolean) =>
  setConfig((prev) =>
  prev
  ? { ...prev, providers: prev.providers.map((p) => (p.id === provider.id ? { ...p, enabled: next } : p)) }
  : prev
  );
  patch(enabled);
  try {
  await apiFetch(`/api/admin/providers/${encodeURIComponent(provider.id)}/toggle`, {
  method: "POST",
  body: JSON.stringify({ enabled }),
  });
  } catch (err: any) {
  patch(!enabled);
  notify("error", err.message || "Failed to toggle provider");
  }
  };


  const getEffectiveKeys = (p: ProviderItem) =>
    p.id === "antigravity" ? Math.max(p.keyCount, agyStatus?.accountCount || 0) : p.keyCount;

  const isProviderConnected = (p: ProviderItem) =>
    p.requiresUrl
      ? Boolean(p.baseUrl)
      : getEffectiveKeys(p) > 0 || Boolean(p.hasEnvKey) || isProviderKeyless(p);

  const filteredProviders = useMemo(() => {
    const list = config?.providers || [];
    const q = search.trim().toLowerCase();
    return list.filter((p) => {
      if (q && !p.name.toLowerCase().includes(q) && !p.id.toLowerCase().includes(q)) return false;
      const connected = isProviderConnected(p);
      if (statusFilter === "configured" && !connected) return false;
      if (statusFilter === "disabled" && (!connected || p.enabled)) return false;
      const cat = getProviderCategory(p);
      if (categoryFilter === "oauth" && cat !== "oauth") return false;
      if (categoryFilter === "apikey" && cat !== "apikey" && cat !== "keyless") return false;
      if (categoryFilter === "search" && !isSearchFetchProvider(p)) return false;
      if (categoryFilter === "custom" && cat !== "custom") return false;
      return true;
    });
  }, [config, search, statusFilter, categoryFilter, agyStatus]);

  const sections = useMemo(() => {
    const sortConnectedFirst = (items: ProviderItem[]) =>
      items.toSorted((a, b) => {
        const ca = isProviderConnected(a) ? 0 : 1;
        const cb = isProviderConnected(b) ? 0 : 1;
        if (ca !== cb) return ca - cb;
        return a.name.localeCompare(b.name);
      });

    const oauth = sortConnectedFirst(
      filteredProviders.filter((p) => getProviderCategory(p) === "oauth")
    );
    const apikey = sortConnectedFirst(
      filteredProviders.filter((p) => getProviderCategory(p) === "apikey")
    );
    const keyless = sortConnectedFirst(
      filteredProviders.filter((p) => getProviderCategory(p) === "keyless")
    );
    const custom = sortConnectedFirst(
      filteredProviders.filter((p) => getProviderCategory(p) === "custom")
    );
    // Search and fetch share ONE section; a provider appears once and its
    // role(s) are shown as badges on the card (e.g. Firecrawl = search + fetch).
    const searchFetch = sortConnectedFirst(filteredProviders.filter(isSearchFetchProvider));

    return [
      { id: "oauth", title: t("providers.sectionOAuth"), icon: "verified_user", items: oauth },
      { id: "apikey", title: t("providers.sectionApiKey"), icon: "key", items: apikey },
      { id: "keyless", title: t("providers.sectionKeyless"), icon: "bolt", items: keyless },
      {
        id: "search-fetch",
        title: t("providers.sectionSearchFetch"),
        icon: "travel_explore",
        items: searchFetch,
      },
      { id: "custom", title: t("providers.sectionCustom"), icon: "extension", items: custom },
    ].filter((s) => s.items.length > 0);
  }, [filteredProviders, t, agyStatus]);

  /**
   * The worst persisted test failure for this provider (most recent), so the
   * list keeps showing the error the detail page found — the brief's genie-4
   * case was visible on this list.
   */
  const storedTests = useMemo(() => loadStoredModelTests(), [config]);
  const failureFor = (providerId: string) => {
    const failures = Object.values(storedTests).filter(
      (r) => r.provider === providerId && !r.success && r.classification !== "ok",
    );
    return failures.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0))[0] || null;
  };

  const renderProviderCard = (p: ProviderItem) => {
    const lastFailure = failureFor(p.id);
    const effectiveKeys = getEffectiveKeys(p);
    const isKeyless = isProviderKeyless(p);
    const isConnected = isProviderConnected(p);
    const cat = getProviderCategory(p);
    const searchFetch = isSearchFetchProvider(p);
    const roles = searchFetch ? getProviderRoles(p) : [];
    // Enabled, has connections, but every one of them is switched off: the
    // provider cannot serve anything even though it looks configured.
    const isDead = isProviderDead(p) && !isKeyless;

    return (
      <Card
        key={p.id}
        hover
        padding="sm"
        onClick={() => onSelectProvider(p.id)}
        className={`flex flex-col justify-between gap-4 ${isConnected && !p.enabled ? "opacity-65" : ""} ${isDead ? "ring-1 ring-amber-500/40" : ""}`}
      >
        {lastFailure && (
          <div className="mt-1" onClick={(e) => e.stopPropagation()}>
            <ErrorDetail
              compact
              value={{
                status: lastFailure.status,
                classification: lastFailure.classification,
                retryable: lastFailure.retryable,
                message: `${lastFailure.model}: ${lastFailure.error || ""}`.trim(),
                upstream: lastFailure.upstream,
                at: lastFailure.savedAt,
              }}
            />
          </div>
        )}
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <ProviderIcon providerId={p.id} size={36} version={p.iconUpdatedAt} />
            <div className="min-w-0">
              <h3 className="font-semibold text-sm text-text-main truncate">{p.name}</h3>
              <p className="text-xs font-mono text-text-muted truncate">{p.id}</p>
            </div>
          </div>
          {isConnected && (
            <div onClick={(e) => e.stopPropagation()}>
              <Toggle
                size="sm"
                checked={p.enabled}
                onChange={(val) => handleToggleProvider(p, val)}
              />
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {isConnected ? (
            !p.enabled ? (
              <Badge variant="default" size="sm" dot>
                {t("common.disabled")}
              </Badge>
            ) : (
              <Badge variant="success" size="sm" dot>
                {isKeyless && effectiveKeys === 0 && !p.hasEnvKey
                  ? t("common.active")
                  : t("providers.connectedCount", {
                      count: Math.max(effectiveKeys, p.hasEnvKey ? 1 : 0),
                    })}
              </Badge>
            )
          ) : (
            <Badge variant="default" size="sm">
              {t("providers.noConnections")}
            </Badge>
          )}

          {isDead && (
            <Badge variant="warning" size="sm" dot>
              {t("providers.noUsableCredentialShort")}
            </Badge>
          )}

          {isConnected && !searchFetch && p.models.length > 0 && (
            <Badge variant="default" size="sm">
              {t("providers.modelsCount", { count: p.models.length })}
            </Badge>
          )}

          {searchFetch ? (
            <>
              {roles.includes("search") && (
                <Badge key="role-search" variant="info" size="sm">
                  {t("providers.badgeSearch")}
                </Badge>
              )}
              {roles.includes("fetch") && (
                <Badge key="role-fetch" variant="info" size="sm">
                  {t("providers.badgeFetch")}
                </Badge>
              )}
            </>
          ) : cat === "oauth" ? (
            <Badge variant="primary" size="sm">
              OAuth
            </Badge>
          ) : cat === "custom" ? (
            <Badge variant="info" size="sm">
              {p.protocol}
            </Badge>
          ) : cat === "apikey" ? (
            <Badge variant="default" size="sm">
              API Key
            </Badge>
          ) : null}

          {isProviderKeyless(p) && searchFetch && (
            <Badge variant="success" size="sm">
              {t("providers.badgeKeyless")}
            </Badge>
          )}

          {p.freeTier && cat !== "keyless" && !isProviderKeyless(p) && (
            <Badge variant="success" size="sm">
              Free Tier
            </Badge>
          )}
        </div>

        <div className="flex items-center justify-between pt-2 border-t border-border-subtle">
          <span className="text-[11px] font-mono text-text-muted truncate max-w-[180px]">
            {p.baseUrl || "native-binding"}
          </span>
          <Button
            size="xs"
            variant="outline"
            icon="tune"
            onClick={(e) => {
              e.stopPropagation();
              onSelectProvider(p.id);
            }}
          >
            {t("providers.manage")}
          </Button>
        </div>
      </Card>
    );
  };

  return (
    <div ref={pageRef} className="flex flex-col gap-6">
      {syncError && (
        <ErrorDetail
          value={syncError}
          raw={syncError.upstream}
        />
      )}
      {config && config.modelSynced === false && Object.keys(config.modelMeta || {}).length > 0 && (
        <div className="flex items-center justify-between gap-3 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-400">
          <div className="flex items-start gap-2">
            <span className="material-symbols-outlined text-[18px] leading-none">warning</span>
            <div>
              <p className="font-medium">{t("providers.notSyncedTitle")}</p>
              <p className="mt-0.5 opacity-90">{t("providers.notSyncedHint")}</p>
            </div>
          </div>
          <Button
            size="sm"
            variant="secondary"
            icon="sync"
            loading={syncingAll !== null}
            onClick={handleSyncAllRoutes}
            className="shrink-0"
          >
            {syncingAll !== null
              ? t("providers.syncingRoutes", { count: syncingAll })
              : t("providers.syncAllRoutes")}
          </Button>
        </div>
      )}
      {/* Toolbar */}
      <div className="flex flex-col gap-3">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2.5 flex-1">
            <Input
              className="w-full sm:w-60"
              icon="search"
              placeholder={t("common.search")}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <SegmentedControl
              size="sm"
              value={categoryFilter}
              onChange={(v) => setCategoryFilter(v as CategoryFilter)}
              options={[
                { value: "all", label: t("providers.categoryAll") },
                { value: "oauth", label: t("providers.categoryOAuth") },
                { value: "apikey", label: t("providers.categoryApiKey") },
                { value: "search", label: t("providers.categorySearch") },
                { value: "custom", label: t("providers.categoryCustom") },
              ]}
            />
            <SegmentedControl
              size="sm"
              value={statusFilter}
              onChange={(v) => setStatusFilter(v as StatusFilter)}
              options={[
                { value: "all", label: t("providers.filterAll") },
                { value: "configured", label: t("providers.filterConfigured") },
                { value: "disabled", label: t("providers.filterDisabled") },
              ]}
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="secondary"
              icon="add"
              onClick={() => setCompatibleVariant("openai")}
            >
              {t("providers.addOpenAI")}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              icon="add"
              onClick={() => setCompatibleVariant("anthropic")}
            >
              {t("providers.addAnthropic")}
            </Button>
          </div>
        </div>
      </div>

      {/* Provider Sections */}
      {loading ? (
        <div className="flex flex-col items-center justify-center gap-3 py-16 text-sm text-text-muted">
          <span className="material-symbols-outlined text-[28px] animate-spin">progress_activity</span>
          {t("common.loading")}
        </div>
      ) : loadError ? (
        <Card padding="lg">
          <div className="text-center py-8 space-y-3">
            <p className="text-sm text-red-500">{t("providers.listLoadFailed")}</p>
            <p className="text-xs text-text-muted break-words">{loadError}</p>
            <Button size="sm" icon="refresh" onClick={() => { setLoading(true); void loadAll(); }}>
              {t("common.retry")}
            </Button>
          </div>
        </Card>
      ) : sections.length === 0 ? (
        <Card padding="lg">
          <div className="text-center py-8 text-sm text-text-muted">
            No providers match your search or filters.
          </div>
        </Card>
      ) : (
        <div className="flex flex-col gap-8">
          {sections.map((section) => (
            <div key={section.id} className="flex flex-col gap-3">
              <div className="flex items-center gap-2">
                <span className="material-symbols-outlined text-[20px] text-primary">
                  {section.icon}
                </span>
                <h2 className="text-base sm:text-lg font-semibold text-text-main">
                  {section.title}
                </h2>
                <span className="text-xs text-text-muted">({section.items.length})</span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                {section.items.map(renderProviderCard)}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Add Compatible Modal */}
      {compatibleVariant && (
        <AddCompatibleModal
          variant={compatibleVariant}
          isOpen={Boolean(compatibleVariant)}
          onClose={() => setCompatibleVariant(null)}
          onCreated={loadAll}
        />
      )}
    </div>
  );
}
