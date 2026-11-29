import { useEffect, useState } from "react";
import {
  apiFetch,
  setStoredToken,
  type GatewaySettings,
  type SearchConfig,
} from "@web/lib/api";
import { useI18n } from "@web/i18n";
import { useToast } from "@web/lib/toast";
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
];

const OUTPUT_STYLES = [
  { value: "none", label: "None (Default)" },
  { value: "concise", label: "Concise Prose" },
  { value: "yagni", label: "YAGNI (Minimal Code)" },
  { value: "ponytail", label: "Senior Pragmatic" },
  { value: "action-first", label: "Action First" },
];

const SEARCH_ENGINES = [
  { value: "auto", label: "Auto Cascade (Configured -> DuckDuckGo)" },
  { value: "searxng", label: "SearXNG (Self-Hosted)" },
  { value: "serper", label: "Google Serper" },
  { value: "brave", label: "Brave Search" },
  { value: "tavily", label: "Tavily AI Search" },
  { value: "firecrawl", label: "Firecrawl" },
  { value: "exa", label: "Exa" },
  { value: "context7", label: "Context7" },
  { value: "linkup", label: "Linkup" },
  { value: "searchapi", label: "SearchAPI" },
  { value: "ydc", label: "You.com (YDC)" },
  { value: "duckduckgo", label: "DuckDuckGo (Keyless)" },
];

export default function SettingsPage() {
  const { t } = useI18n();
  const { notify } = useToast();

  // Auth token state
  const [hasCustomToken, setHasCustomToken] = useState(false);
  const [tokenPreview, setTokenPreview] = useState<string | null>(null);
  const [newToken, setNewToken] = useState("");
  const [savingToken, setSavingToken] = useState(false);

  // Gateway settings state
  const [settings, setSettings] = useState<GatewaySettings>({
    defaultRoutingStrategy: "priority",
    defaultOutputStyle: "none",
    enableModalityBridge: true,
    enableContextCompression: true,
    enableJinaReader: true,
    enableMcpServer: false,
    enableQuotaSharing: false,
    enableCircuitBreaker: true,
  });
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

  const loadAll = async () => {
    try {
      const [tokRes, setRes, searchRes] = await Promise.all([
        apiFetch<{ hasCustomToken: boolean; preview: string | null }>("/api/admin/settings/auth-token"),
        apiFetch<{ settings: GatewaySettings }>("/api/admin/settings"),
        apiFetch<{ searchConfig: SearchConfig }>("/api/admin/search"),
      ]);
      setHasCustomToken(tokRes.hasCustomToken);
      setTokenPreview(tokRes.preview);
      if (setRes.settings) setSettings(setRes.settings);
      if (searchRes.searchConfig) setSearchCfg(searchRes.searchConfig);
    } catch (err: any) {
      notify("error", err.message || "Failed to load settings");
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
      notify("info", "Reverted to Worker env AUTH_TOKEN");
    } catch (err: any) {
      notify("error", err.message || "Failed to revert token");
    } finally {
      setSavingToken(false);
    }
  };

  const updateGatewaySettings = async (patch: Partial<GatewaySettings>) => {
    const next = { ...settings, ...patch };
    setSettings(next);
    setSavingSettings(true);
    try {
      await apiFetch("/api/admin/settings", {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
      notify("success", "Gateway settings updated");
    } catch (err: any) {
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
        body: JSON.stringify(searchCfg),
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
        <div className="flex flex-col gap-5">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Select
              label={t("settings.defaultStrategy")}
              options={ROUTING_STRATEGIES}
              value={settings.defaultRoutingStrategy}
              onChange={(e) => updateGatewaySettings({ defaultRoutingStrategy: e.target.value })}
            />
            <Select
              label={t("settings.defaultStyle")}
              options={OUTPUT_STYLES}
              value={settings.defaultOutputStyle}
              onChange={(e) => updateGatewaySettings({ defaultOutputStyle: e.target.value })}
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
            <Toggle
              checked={settings.enableJinaReader}
              onChange={(v) => updateGatewaySettings({ enableJinaReader: v })}
              label={t("settings.jinaReader")}
            />
            <Toggle
              checked={settings.enableMcpServer}
              onChange={(v) => updateGatewaySettings({ enableMcpServer: v })}
              label={t("settings.mcpServer")}
            />
            <Toggle
              checked={settings.enableQuotaSharing}
              onChange={(v) => updateGatewaySettings({ enableQuotaSharing: v })}
              label={t("settings.quotaSharing")}
            />
            <Toggle
              checked={settings.enableCircuitBreaker !== false}
              onChange={(v) => updateGatewaySettings({ enableCircuitBreaker: v })}
              label={t("settings.circuitBreaker")}
            />
          </div>
        </div>
      </Card>

      {/* Web Search & RAG */}
      <Card
        title={t("settings.searchTitle")}
        subtitle={t("settings.searchDesc")}
        icon="travel_explore"
        action={
          <Button size="sm" onClick={handleSaveSearch} loading={savingSearch}>
            {t("common.save")}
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
            <Input
              label="SearXNG Instance URL"
              placeholder="https://searx.example.com"
              value={searchCfg.searxngUrl}
              onChange={(e) => setSearchCfg({ ...searchCfg, searxngUrl: e.target.value })}
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            <Input
              label="Serper API Key"
              placeholder="Enter key..."
              value={searchCfg.serperApiKey}
              onChange={(e) => setSearchCfg({ ...searchCfg, serperApiKey: e.target.value })}
            />
            <Input
              label="Brave Search API Key"
              placeholder="Enter key..."
              value={searchCfg.braveApiKey}
              onChange={(e) => setSearchCfg({ ...searchCfg, braveApiKey: e.target.value })}
            />
            <Input
              label="Tavily API Key"
              placeholder="tvly-..."
              value={searchCfg.tavilyApiKey}
              onChange={(e) => setSearchCfg({ ...searchCfg, tavilyApiKey: e.target.value })}
            />
            <Input
              label="Firecrawl API Key"
              placeholder="fc-..."
              value={searchCfg.firecrawlApiKey}
              onChange={(e) => setSearchCfg({ ...searchCfg, firecrawlApiKey: e.target.value })}
            />
            <Input
              label="Exa API Key"
              placeholder="Enter key..."
              value={searchCfg.exaApiKey}
              onChange={(e) => setSearchCfg({ ...searchCfg, exaApiKey: e.target.value })}
            />
            <Input
              label="Context7 API Key"
              placeholder="Enter key..."
              value={searchCfg.context7ApiKey}
              onChange={(e) => setSearchCfg({ ...searchCfg, context7ApiKey: e.target.value })}
            />
            <Input
              label="Linkup API Key"
              placeholder="Enter key..."
              value={searchCfg.linkupApiKey}
              onChange={(e) => setSearchCfg({ ...searchCfg, linkupApiKey: e.target.value })}
            />
            <Input
              label="SearchAPI Key"
              placeholder="Enter key..."
              value={searchCfg.searchapiApiKey}
              onChange={(e) => setSearchCfg({ ...searchCfg, searchapiApiKey: e.target.value })}
            />
            <Input
              label="You.com (YDC) API Key"
              placeholder="Enter key..."
              value={searchCfg.ydcApiKey}
              onChange={(e) => setSearchCfg({ ...searchCfg, ydcApiKey: e.target.value })}
            />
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

      {/* Media & Workers AI Endpoints */}
      <Card title={t("settings.mediaTitle")} subtitle={t("settings.mediaDesc")} icon="perm_media">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <div className="p-3 rounded-xl bg-bg border border-border-subtle">
            <div className="font-mono font-semibold text-text-main">POST /v1/images/generations</div>
            <p className="text-text-muted mt-1">
              Cloudflare Workers AI (<code>@cf/black-forest-labs/flux-1-schnell</code>) with Pollinations fallback.
            </p>
          </div>
          <div className="p-3 rounded-xl bg-bg border border-border-subtle">
            <div className="font-mono font-semibold text-text-main">POST /v1/images/edits</div>
            <p className="text-text-muted mt-1">OpenAI-compatible image variation & prompt editing endpoint.</p>
          </div>
          <div className="p-3 rounded-xl bg-bg border border-border-subtle">
            <div className="font-mono font-semibold text-text-main">POST /v1/audio/speech</div>
            <p className="text-text-muted mt-1">
              Text-to-Speech via Workers AI (<code>@cf/myshell/melotts</code>) or OpenAI fallback.
            </p>
          </div>
          <div className="p-3 rounded-xl bg-bg border border-border-subtle">
            <div className="font-mono font-semibold text-text-main">POST /v1/audio/transcriptions</div>
            <p className="text-text-muted mt-1">
              Speech-to-Text via Workers AI (<code>@cf/openai/whisper</code>) or OpenAI fallback.
            </p>
          </div>
        </div>
      </Card>
    </div>
  );
}
