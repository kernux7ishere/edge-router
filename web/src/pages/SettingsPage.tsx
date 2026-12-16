import { useEffect, useState } from "react";
import {
  apiFetch,
  setStoredToken,
  type GatewaySettings,
  type SearchConfig,
} from "@web/lib/api";
import { useI18n } from "@web/i18n";
import { useToast } from "@web/lib/toast";
import { lockSession } from "@web/lib/sessionLock";
import Card from "@web/components/ui/Card";
import Button from "@web/components/ui/Button";
import Input from "@web/components/ui/Input";
import Select from "@web/components/ui/Select";
import Toggle from "@web/components/ui/Toggle";
import Badge from "@web/components/ui/Badge";

const ROUTING_STRATEGIES = [
  { value: "priority", label: "Priority" },
  { value: "round-robin", label: "Round Robin" },
  { value: "p2c", label: "Power of Two Choices (P2C)" },
  { value: "lowest-cost", label: "Lowest Cost" },
  { value: "least-used", label: "Least Used" },
  { value: "weighted", label: "Weighted" },
  { value: "lkgp", label: "Last Known Good Provider (LKGP)" },
  { value: "session-affinity", label: "Session Affinity" },
  { value: "random", label: "Random" },
  { value: "auto-combo", label: "Auto (latency-aware: lowest TTFT first)" },
];

const DEFAULT_SEARCH_ORDER = ["tavily", "exa", "firecrawl", "serper"];
const DEFAULT_FETCH_ORDER = ["jina-reader", "firecrawl"];

const PROVIDER_LABELS: Record<string, { name: string; badge?: string }> = {
  tavily: { name: "Tavily" },
  exa: { name: "Exa" },
  firecrawl: { name: "Firecrawl", badge: "Search + Fetch" },
  serper: { name: "Google Serper" },
  "jina-reader": { name: "Jina Reader", badge: "Keyless" },
};

function mergeOrder(order: string[] | undefined, defaults: string[]): string[] {
  const out: string[] = [];
  for (const id of order || []) {
    if (defaults.includes(id) && !out.includes(id)) out.push(id);
  }
  for (const id of defaults) {
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

function moveItem(list: string[], index: number, delta: -1 | 1): string[] {
  const target = index + delta;
  if (target < 0 || target >= list.length) return list;
  const next = [...list];
  [next[index], next[target]] = [next[target], next[index]];
  return next;
}

export default function SettingsPage() {
  const { t } = useI18n();
  const { notify } = useToast();

  // Auth token state
  const [hasCustomToken, setHasCustomToken] = useState(false);
  const [tokenPreview, setTokenPreview] = useState<string | null>(null);
  const [newToken, setNewToken] = useState("");
  const [savingToken, setSavingToken] = useState(false);

  // Gateway settings state. Nothing is rendered until the stored values arrive,
  // so a switch can never flash ON before its real (OFF) value loads.
  const [settings, setSettings] = useState<GatewaySettings | null>(null);
  const [savingSettings, setSavingSettings] = useState(false);

  // Search & Fetch config state
  const [searchCfg, setSearchCfg] = useState<SearchConfig>({
    activeProvider: "auto",
    searchOrder: DEFAULT_SEARCH_ORDER,
    disabledSearchProviders: [],
    fetchOrder: DEFAULT_FETCH_ORDER,
    disabledFetchProviders: [],
    searxngUrl: "",
    serperApiKey: "",
    braveApiKey: "",
    tavilyApiKey: "",
    firecrawlApiKey: "",
    exaApiKey: "",
    context7ApiKey: "",
    linkupApiKey: "",
    searchapiApiKey: "",
    ydcApiKey: "",
  });
  const [savingSearch, setSavingSearch] = useState(false);
  const [testQuery, setTestQuery] = useState("");
  const [testingSearch, setTestingSearch] = useState(false);
  const [searchResults, setSearchResults] = useState<{
    engine: string;
    took_ms?: number;
    results: Array<{ title: string; url: string; content: string }>;
  } | null>(null);
  const [testFetchUrl, setTestFetchUrl] = useState("");
  const [testingFetch, setTestingFetch] = useState(false);
  const [fetchResult, setFetchResult] = useState<{
    provider: string;
    took_ms?: number;
    title: string;
    url: string;
    content: string;
  } | null>(null);

  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadingSettings, setLoadingSettings] = useState(true);

  const loadAll = async () => {
    setLoadError(null);
    // P2-28: each card loads on its own — a failing auth-token call must not
    // leave the routing card stuck on a skeleton, nor hide a good response.
    try {
      const [tokRes, setRes, searchRes] = await Promise.allSettled([
        apiFetch<{ hasCustomToken: boolean; preview: string | null }>("/api/admin/settings/auth-token"),
        apiFetch<{ settings: GatewaySettings }>("/api/admin/settings"),
        apiFetch<{ searchConfig: SearchConfig }>("/api/admin/search"),
      ]);
      const failures: string[] = [];
      if (tokRes.status === "fulfilled") {
        setHasCustomToken(tokRes.value.hasCustomToken);
        setTokenPreview(tokRes.value.preview);
      } else {
        failures.push(tokRes.reason?.message || "auth token");
      }
      if (setRes.status === "fulfilled") {
        setSettings(setRes.value.settings ?? null);
      } else {
        failures.push(setRes.reason?.message || "settings");
      }
      if (searchRes.status === "fulfilled") {
        if (searchRes.value.searchConfig) setSearchCfg(searchRes.value.searchConfig);
      } else {
        failures.push(searchRes.reason?.message || "search config");
      }
      // Only an all-out failure blocks the routing card with an error.
      setLoadError(
        failures.length === 3 ? failures.join(" · ") || "Failed to load settings" : null
      );
      if (failures.length > 0) {
        notify("error", failures[0]);
      }
      // The test query/results are session state: start clean on every load.
      setTestQuery("");
      setSearchResults(null);
    } finally {
      setLoadingSettings(false);
    }
  };

  useEffect(() => {
    loadAll();
  }, []);

  const handleSaveToken = async () => {
    const trimmed = newToken.trim();
    if (trimmed.length < 4) {
      notify("error", "Token must be at least 4 characters");
      return;
    }
    setSavingToken(true);
    try {
      const res = await apiFetch<{ preview: string }>("/api/admin/settings/auth-token", {
        method: "PUT",
        body: JSON.stringify({ token: trimmed }),
      });
      setStoredToken(trimmed);
      setHasCustomToken(true);
      setTokenPreview(res.preview);
      setNewToken("");
      notify("success", "Master AUTH_TOKEN saved to KV");
    } catch (err: any) {
      notify("error", err.message || "Failed to update token");
    } finally {
      setSavingToken(false);
    }
  };

  const handleRevertToken = async () => {
    setSavingToken(true);
    try {
      await apiFetch("/api/admin/settings/auth-token", { method: "DELETE" });
      setHasCustomToken(false);
      setTokenPreview(null);
      // P1-18: the KV token is gone, so the token this browser holds is dead.
      // Clear it and lock deliberately — otherwise the next API call 401s and
      // drops the user on the login screen as if the session had crashed.
      const message =
        "Reverted to Worker env AUTH_TOKEN. Sign in again with the env token.";
      notify("info", message);
      lockSession({ message });
    } catch (err: any) {
      notify("error", err.message || "Failed to revert token");
    } finally {
      setSavingToken(false);
    }
  };

  const updateGatewaySettings = async (patch: Partial<GatewaySettings>) => {
    // P1-19: keep the last confirmed value so a failed PATCH rolls back.
    const previous = settings;
    const next = { ...(settings ?? ({} as GatewaySettings)), ...patch };
    setSettings(next);
    setSavingSettings(true);
    try {
      await apiFetch("/api/admin/settings", {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
      notify("success", "Gateway settings updated");
    } catch (err: any) {
      setSettings(previous);
      notify("error", err.message || "Failed to save settings");
    } finally {
      setSavingSettings(false);
    }
  };

  const searchOrder = mergeOrder(searchCfg.searchOrder, DEFAULT_SEARCH_ORDER);
  const disabledSearch = new Set(searchCfg.disabledSearchProviders || []);
  const fetchOrder = mergeOrder(searchCfg.fetchOrder, DEFAULT_FETCH_ORDER);
  const disabledFetch = new Set(searchCfg.disabledFetchProviders || []);

  const toggleSearchProvider = (id: string, enabled: boolean) => {
    const nextDisabled = new Set(disabledSearch);
    if (enabled) nextDisabled.delete(id);
    else nextDisabled.add(id);
    setSearchCfg({
      ...searchCfg,
      searchOrder,
      disabledSearchProviders: Array.from(nextDisabled),
    });
  };

  const toggleFetchProvider = (id: string, enabled: boolean) => {
    const nextDisabled = new Set(disabledFetch);
    if (enabled) nextDisabled.delete(id);
    else nextDisabled.add(id);
    setSearchCfg({
      ...searchCfg,
      fetchOrder,
      disabledFetchProviders: Array.from(nextDisabled),
    });
  };

  const handleSaveSearch = async () => {
    setSavingSearch(true);
    try {
      const res = await apiFetch<{ searchConfig: SearchConfig }>("/api/admin/search", {
        method: "POST",
        body: JSON.stringify({
          activeProvider: "auto",
          searchOrder,
          disabledSearchProviders: Array.from(disabledSearch),
          fetchOrder,
          disabledFetchProviders: Array.from(disabledFetch),
        }),
      });
      if (res.searchConfig) setSearchCfg(res.searchConfig);
      notify("success", "Search & Fetch configuration saved");
    } catch (err: any) {
      notify("error", err.message || "Failed to save search config");
    } finally {
      setSavingSearch(false);
    }
  };

  const handleTestSearch = async () => {
    if (!testQuery.trim()) return;
    setTestingSearch(true);
    try {
      const res = await apiFetch<{
        ok: boolean;
        engine: string;
        took_ms?: number;
        results: Array<{ title: string; url: string; content: string }>;
      }>("/api/admin/search/test", {
        method: "POST",
        body: JSON.stringify({ query: testQuery.trim(), provider: "auto" }),
      });
      setSearchResults({ engine: res.engine, took_ms: res.took_ms, results: res.results || [] });
    } catch (err: any) {
      notify("error", err.message || "Search test failed");
    } finally {
      setTestingSearch(false);
    }
  };

  const handleTestFetch = async () => {
    if (!testFetchUrl.trim()) return;
    setTestingFetch(true);
    try {
      const res = await apiFetch<{
        ok: boolean;
        provider: string;
        took_ms?: number;
        title: string;
        url: string;
        content: string;
      }>("/api/admin/fetch/test", {
        method: "POST",
        body: JSON.stringify({ url: testFetchUrl.trim() }),
      });
      setFetchResult({
        provider: res.provider,
        took_ms: res.took_ms,
        title: res.title,
        url: res.url,
        content: res.content,
      });
    } catch (err: any) {
      notify("error", err.message || "Fetch test failed");
    } finally {
      setTestingFetch(false);
    }
  };

  return (
    <div className="flex flex-col gap-6">
      {/* Security / AUTH_TOKEN */}
      <Card
        title={t("settings.securityTitle")}
        subtitle={t("settings.securityDesc")}
        icon="shield"
        action={
          <Badge variant={hasCustomToken ? "success" : "default"} dot>
            {hasCustomToken ? t("settings.kvTokenActive") : t("settings.envTokenActive")}
          </Badge>
        }
      >
        <div className="flex flex-col gap-4">
          {tokenPreview && (
            <div className="text-xs text-text-muted">
              Active KV token preview: <code className="font-mono text-text-main">{tokenPreview}</code>
            </div>
          )}
          <div className="flex flex-col sm:flex-row gap-3 items-end">
            <Input
              className="flex-1"
              type="password"
              label={t("settings.newToken")}
              placeholder="Enter new master token (min 4 chars)..."
              value={newToken}
              onChange={(e) => setNewToken(e.target.value)}
            />
            <div className="flex items-center gap-2 shrink-0">
              <Button
                onClick={handleSaveToken}
                loading={savingToken}
                disabled={newToken.trim().length < 4}
              >
                {t("settings.updateToken")}
              </Button>
              {hasCustomToken && (
                <Button variant="secondary" onClick={handleRevertToken} loading={savingToken}>
                  {t("settings.revertToken")}
                </Button>
              )}
            </div>
          </div>
        </div>
      </Card>

      {/* Routing & Optimization Pipeline */}
      <Card
        title={t("settings.routingTitle")}
        subtitle={t("settings.routingDesc")}
        icon="tune"
        action={savingSettings ? <Badge variant="info">Saving...</Badge> : undefined}
      >
        {settings ? (
          <div className="flex flex-col gap-5">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <Select
                label={t("settings.defaultStrategy")}
                options={ROUTING_STRATEGIES}
                value={settings.defaultRoutingStrategy}
                onChange={(e) => updateGatewaySettings({ defaultRoutingStrategy: e.target.value })}
              />
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-2 border-t border-border-subtle">
              <Toggle
                checked={settings.enableModalityBridge}
                onChange={(v) => updateGatewaySettings({ enableModalityBridge: v })}
                label={t("settings.modalityBridge")}
              />
              <Toggle
                checked={settings.enableContextCompression}
                onChange={(v) => updateGatewaySettings({ enableContextCompression: v })}
                label={t("settings.contextCompression")}
              />
            </div>
            <p className="text-xs text-text-muted">
              Provider circuit breakers are managed in Usage &amp; Circuits; image/audio endpoints are
              documented in the API reference (Endpoint &amp; Key page).
            </p>
          </div>
        ) : (
          loadError && !loadingSettings ? (
            <div className="flex flex-col items-start gap-2 text-sm text-text-muted">
              <p className="text-red-500">{loadError}</p>
              <Button size="sm" icon="refresh" onClick={() => { setLoadingSettings(true); void loadAll(); }}>
                {t("common.retry")}
              </Button>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3" aria-busy="true">
              {[0, 1, 2].map((i) => (
                <div key={i} className="h-10 rounded-lg bg-surface-2 animate-pulse" />
              ))}
            </div>
          )
        )}
      </Card>

      {/* Web Search & RAG */}
      <Card
        title={t("settings.searchTitle")}
        subtitle={t("settings.searchDesc")}
        icon="travel_explore"
        action={
          <Button size="sm" onClick={handleSaveSearch} loading={savingSearch}>
            {t("settings.saveSearchConfig")}
          </Button>
        }
      >
        <div className="flex flex-col gap-5">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {/* Web Search order */}
            <div className="rounded-xl border border-border-subtle bg-surface-2/30 p-3.5 flex flex-col gap-2.5">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h4 className="text-sm font-semibold text-text-main">Web Search</h4>
                  <p className="text-[11px] text-text-muted font-mono">POST /v1/search</p>
                </div>
                <Badge variant="info" size="sm">
                  {searchOrder.filter((id) => !disabledSearch.has(id)).length}/{searchOrder.length}
                </Badge>
              </div>
              <div className="flex flex-col gap-1.5">
                {searchOrder.map((id, idx) => {
                  const enabled = !disabledSearch.has(id);
                  const meta = PROVIDER_LABELS[id] || { name: id };
                  return (
                    <div
                      key={id}
                      className={`flex items-center justify-between gap-2 rounded-lg border border-border-subtle bg-bg px-2.5 py-2 ${
                        enabled ? "" : "opacity-55"
                      }`}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-[11px] font-mono text-text-muted w-4">#{idx + 1}</span>
                        <span className="text-xs font-medium text-text-main truncate">{meta.name}</span>
                        {meta.badge && (
                          <Badge variant="default" size="sm">
                            {meta.badge}
                          </Badge>
                        )}
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => setSearchCfg({ ...searchCfg, searchOrder: moveItem(searchOrder, idx, -1) })}
                          disabled={idx === 0}
                          className="p-1 rounded hover:bg-surface-2 text-text-muted hover:text-text-main disabled:opacity-30 cursor-pointer disabled:cursor-not-allowed"
                          title="Move up"
                        >
                          <span className="material-symbols-outlined text-[16px]">arrow_upward</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => setSearchCfg({ ...searchCfg, searchOrder: moveItem(searchOrder, idx, 1) })}
                          disabled={idx === searchOrder.length - 1}
                          className="p-1 rounded hover:bg-surface-2 text-text-muted hover:text-text-main disabled:opacity-30 cursor-pointer disabled:cursor-not-allowed"
                          title="Move down"
                        >
                          <span className="material-symbols-outlined text-[16px]">arrow_downward</span>
                        </button>
                        <Toggle
                          size="sm"
                          checked={enabled}
                          onChange={(checked) => toggleSearchProvider(id, checked)}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Web Fetch order */}
            <div className="rounded-xl border border-border-subtle bg-surface-2/30 p-3.5 flex flex-col gap-2.5">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h4 className="text-sm font-semibold text-text-main">Web Fetch</h4>
                  <p className="text-[11px] text-text-muted font-mono">POST /v1/web/fetch</p>
                </div>
                <Badge variant="info" size="sm">
                  {fetchOrder.filter((id) => !disabledFetch.has(id)).length}/{fetchOrder.length}
                </Badge>
              </div>
              <div className="flex flex-col gap-1.5">
                {fetchOrder.map((id, idx) => {
                  const enabled = !disabledFetch.has(id);
                  const meta = PROVIDER_LABELS[id] || { name: id };
                  return (
                    <div
                      key={id}
                      className={`flex items-center justify-between gap-2 rounded-lg border border-border-subtle bg-bg px-2.5 py-2 ${
                        enabled ? "" : "opacity-55"
                      }`}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-[11px] font-mono text-text-muted w-4">#{idx + 1}</span>
                        <span className="text-xs font-medium text-text-main truncate">{meta.name}</span>
                        {meta.badge && (
                          <Badge variant="default" size="sm">
                            {meta.badge}
                          </Badge>
                        )}
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => setSearchCfg({ ...searchCfg, fetchOrder: moveItem(fetchOrder, idx, -1) })}
                          disabled={idx === 0}
                          className="p-1 rounded hover:bg-surface-2 text-text-muted hover:text-text-main disabled:opacity-30 cursor-pointer disabled:cursor-not-allowed"
                          title="Move up"
                        >
                          <span className="material-symbols-outlined text-[16px]">arrow_upward</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => setSearchCfg({ ...searchCfg, fetchOrder: moveItem(fetchOrder, idx, 1) })}
                          disabled={idx === fetchOrder.length - 1}
                          className="p-1 rounded hover:bg-surface-2 text-text-muted hover:text-text-main disabled:opacity-30 cursor-pointer disabled:cursor-not-allowed"
                          title="Move down"
                        >
                          <span className="material-symbols-outlined text-[16px]">arrow_downward</span>
                        </button>
                        <Toggle
                          size="sm"
                          checked={enabled}
                          onChange={(checked) => toggleFetchProvider(id, checked)}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-3.5 py-3 rounded-xl bg-primary/8 border border-primary/20 text-xs text-text-muted">
            <div className="flex items-start gap-2.5">
              <span className="material-symbols-outlined text-primary text-[16px]">info</span>
              <span>{t("settings.searchProvidersHint")}</span>
            </div>
            <Button
              size="sm"
              variant="secondary"
              icon="travel_explore"
              onClick={() => {
                window.history.pushState({}, "", "/providers");
                window.dispatchEvent(new PopStateEvent("popstate"));
              }}
            >
              {t("settings.manageSearchProviders")}
            </Button>
          </div>

          <div className="pt-3 border-t border-border-subtle flex flex-col gap-3">
            <div className="flex flex-col sm:flex-row gap-2">
              <Input
                className="flex-1"
                placeholder={t("settings.testQueryPlaceholder")}
                value={testQuery}
                onChange={(e) => setTestQuery(e.target.value)}
              />
              <Button
                variant="secondary"
                icon="search"
                onClick={handleTestSearch}
                loading={testingSearch}
                disabled={!testQuery.trim()}
              >
                {t("settings.testSearch")}
              </Button>
            </div>

            {searchResults && (
              <div className="p-3 rounded-xl bg-bg border border-border-subtle flex flex-col gap-2">
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => {
                      setSearchResults(null);
                      setTestQuery("");
                    }}
                    className="inline-flex items-center gap-1 text-[11px] text-text-muted hover:text-text-main cursor-pointer"
                  >
                    <span className="material-symbols-outlined text-[13px]">close</span>
                    {t("settings.clearTestResults")}
                  </button>
                </div>
                <div className="flex items-center gap-2 text-xs text-text-muted">
                  <Badge variant="primary" size="sm">
                    {searchResults.engine}
                  </Badge>
                  {searchResults.took_ms !== undefined && <span>{searchResults.took_ms}ms</span>}
                  <span>· {searchResults.results.length} result(s)</span>
                </div>
                {searchResults.results.map((r, i) => (
                  <div key={i} className="text-xs border-t border-border-subtle pt-2 first:border-t-0 first:pt-0">
                    <div className="font-semibold text-text-main">{r.title}</div>
                    <div className="font-mono text-[11px] text-primary truncate">{r.url}</div>
                    <p className="text-text-muted line-clamp-2 mt-0.5">{r.content}</p>
                  </div>
                ))}
              </div>
            )}

            <div className="flex flex-col sm:flex-row gap-2 pt-2 border-t border-border-subtle">
              <Input
                className="flex-1"
                placeholder="https://example.com"
                value={testFetchUrl}
                onChange={(e) => setTestFetchUrl(e.target.value)}
              />
              <Button
                variant="secondary"
                icon="language"
                onClick={handleTestFetch}
                loading={testingFetch}
                disabled={!testFetchUrl.trim()}
              >
                Test Fetch
              </Button>
            </div>

            {fetchResult && (
              <div className="p-3 rounded-xl bg-bg border border-border-subtle flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs text-text-muted">
                    <Badge variant="primary" size="sm">
                      {fetchResult.provider}
                    </Badge>
                    {fetchResult.took_ms !== undefined && <span>{fetchResult.took_ms}ms</span>}
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setFetchResult(null);
                      setTestFetchUrl("");
                    }}
                    className="inline-flex items-center gap-1 text-[11px] text-text-muted hover:text-text-main cursor-pointer"
                  >
                    <span className="material-symbols-outlined text-[13px]">close</span>
                    {t("settings.clearTestResults")}
                  </button>
                </div>
                <div className="text-xs font-semibold text-text-main">{fetchResult.title}</div>
                <div className="font-mono text-[11px] text-primary truncate">{fetchResult.url}</div>
                <pre className="text-[11px] text-text-muted whitespace-pre-wrap max-h-48 overflow-auto rounded-lg bg-surface-2/40 p-2 font-mono">
                  {fetchResult.content.slice(0, 1500)}
                </pre>
              </div>
            )}
          </div>
        </div>
      </Card>

    </div>
  );
}
