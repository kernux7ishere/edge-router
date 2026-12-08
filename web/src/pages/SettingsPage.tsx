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

// Mirrors SEARCH_PROVIDER_ORDER in src/config/searchProviders.ts: only engines
// the gateway actually ships are offered here.
const SEARCH_ENGINES = [
  { value: "auto", label: "Auto (Tavily → Exa → Firecrawl → Serper)" },
  { value: "tavily", label: "Tavily" },
  { value: "exa", label: "Exa" },
  { value: "firecrawl", label: "Firecrawl" },
  { value: "serper", label: "Google Serper" },
];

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

  // Search config state
  const [searchCfg, setSearchCfg] = useState<SearchConfig>({
    activeProvider: "auto",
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

  const handleSaveSearch = async () => {
    setSavingSearch(true);
    try {
      const res = await apiFetch<{ searchConfig: SearchConfig }>("/api/admin/search", {
        method: "POST",
        body: JSON.stringify({ activeProvider: searchCfg.activeProvider }),
      });
      if (res.searchConfig) setSearchCfg(res.searchConfig);
      notify("success", "Search configuration saved");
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
        body: JSON.stringify({ query: testQuery.trim(), provider: searchCfg.activeProvider }),
      });
      setSearchResults({ engine: res.engine, took_ms: res.took_ms, results: res.results || [] });
    } catch (err: any) {
      notify("error", err.message || "Search test failed");
    } finally {
      setTestingSearch(false);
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
        <div className="flex flex-col gap-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Select
              label={t("settings.activeEngine")}
              options={SEARCH_ENGINES}
              value={searchCfg.activeProvider}
              onChange={(e) => setSearchCfg({ ...searchCfg, activeProvider: e.target.value })}
            />
            <div className="flex flex-col gap-1.5 text-sm font-medium text-text-main">
              {t("settings.searchProvidersTitle")}
              <Button
                size="md"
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
          </div>

          <div className="flex items-start gap-2.5 px-3.5 py-3 rounded-xl bg-primary/8 border border-primary/20 text-xs text-text-muted">
            <span className="material-symbols-outlined text-primary text-[16px]">info</span>
            <span>{t("settings.searchProvidersHint")}</span>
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
          </div>
        </div>
      </Card>

    </div>
  );
}
