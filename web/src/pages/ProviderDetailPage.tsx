import { useCallback, useEffect, useMemo, useState } from "react";
import {
  apiFetch,
  type AdminConfigResponse,
  type AntigravityStatusResponse,
  type ModelTestResult,
  type ProviderItem,
} from "@web/lib/api";
import { useI18n } from "@web/i18n";
import { useToast } from "@web/lib/toast";
import Card from "@web/components/ui/Card";
import Button from "@web/components/ui/Button";
import Input from "@web/components/ui/Input";
import Badge from "@web/components/ui/Badge";
import Toggle from "@web/components/ui/Toggle";
import Modal, { ConfirmModal } from "@web/components/ui/Modal";
import ProviderIcon from "@web/components/ui/ProviderIcon";
import OAuthModal from "@web/components/providers/OAuthModal";

export default function ProviderDetailPage({
  providerId,
  onBack,
  onConfigLoaded,
}: {
  providerId: string;
  onBack: () => void;
  onConfigLoaded?: (cfg: AdminConfigResponse) => void;
}) {
  const { t } = useI18n();
  const { notify } = useToast();

  const [config, setConfig] = useState<AdminConfigResponse | null>(null);
  const [agyStatus, setAgyStatus] = useState<AntigravityStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);

  // API Keys state
  const [showAddKeys, setShowAddKeys] = useState(false);
  const [newKeysText, setNewKeysText] = useState("");
  const [savingKeys, setSavingKeys] = useState(false);

  // Antigravity OAuth state
  const [oauthModalOpen, setOauthModalOpen] = useState(false);
  const [oauthConfigOpen, setOauthConfigOpen] = useState(false);
  const [oauthClientId, setOauthClientId] = useState("");
  const [oauthClientSecret, setOauthClientSecret] = useState("");
  const [savingOauthCfg, setSavingOauthCfg] = useState(false);

  // Endpoint state
  const [customBaseUrl, setCustomBaseUrl] = useState("");
  const [savingEndpoint, setSavingEndpoint] = useState(false);
  const [confirmDeleteProvider, setConfirmDeleteProvider] = useState(false);

  // Models state
  const [modelSearch, setModelSearch] = useState("");
  const [newModel, setNewModel] = useState("");
  const [syncing, setSyncing] = useState(false);
  const [syncInfo, setSyncInfo] = useState<{
    source: string;
    discoverySupported: boolean;
    fetchError: string | null;
    models: string[];
  } | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResults, setTestResults] = useState<Record<string, ModelTestResult>>({});
  const [copiedModel, setCopiedModel] = useState("");
  const [batchToggling, setBatchToggling] = useState(false);

  const isAntigravity = providerId === "antigravity";

  const loadAll = useCallback(async () => {
    try {
      const [cfgRes, agyRes] = await Promise.all([
        apiFetch<AdminConfigResponse>("/api/admin/config"),
        isAntigravity
          ? apiFetch<AntigravityStatusResponse>("/api/admin/antigravity/status")
          : Promise.resolve(null),
      ]);
      setConfig(cfgRes);
      if (agyRes) setAgyStatus(agyRes);
      onConfigLoaded?.(cfgRes);
      const found = cfgRes.providers.find((p) => p.id === providerId);
      if (found) {
        setCustomBaseUrl(found.baseUrl || "");
      }
    } catch (err: any) {
      notify("error", err.message || "Failed to load provider details");
    } finally {
      setLoading(false);
    }
  }, [providerId, isAntigravity, notify, onConfigLoaded]);

  useEffect(() => {
    setLoading(true);
    setSyncInfo(null);
    setTestResults({});
    setModelSearch("");
    setNewModel("");
    setNewKeysText("");
    setShowAddKeys(false);
    loadAll();
  }, [providerId, loadAll]);

  const provider: ProviderItem | null = useMemo(
    () => config?.providers.find((p) => p.id === providerId) || null,
    [config, providerId]
  );

  const modelStates = config?.modelStates || {};

  const handleToggleProvider = async (enabled: boolean) => {
    if (!provider) return;
    try {
      await apiFetch(`/api/admin/providers/${encodeURIComponent(provider.id)}/toggle`, {
        method: "POST",
        body: JSON.stringify({ enabled }),
      });
      setConfig((prev) =>
        prev
          ? {
              ...prev,
              providers: prev.providers.map((p) =>
                p.id === provider.id ? { ...p, enabled } : p
              ),
            }
          : prev
      );
    } catch (err: any) {
      notify("error", err.message || "Failed to toggle provider");
    }
  };

  const handleAddKeys = async () => {
    if (!provider) return;
    const keys = newKeysText
      .split(/[\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (keys.length === 0) return;
    setSavingKeys(true);
    try {
      await apiFetch(`/api/admin/providers/${encodeURIComponent(provider.id)}/keys`, {
        method: "POST",
        body: JSON.stringify({ keys }),
      });
      setNewKeysText("");
      setShowAddKeys(false);
      notify("success", `Added ${keys.length} key(s)`);
      await loadAll();
    } catch (err: any) {
      notify("error", err.message || "Failed to add keys");
    } finally {
      setSavingKeys(false);
    }
  };

  const handleRemoveKeyIndex = async (index: number) => {
    if (!provider) return;
    try {
      await apiFetch(`/api/admin/providers/${encodeURIComponent(provider.id)}/keys`, {
        method: "DELETE",
        body: JSON.stringify({ index }),
      });
      notify("success", "Key removed");
      await loadAll();
    } catch (err: any) {
      notify("error", err.message || "Failed to remove key");
    }
  };

  const handleClearAllKeys = async () => {
    if (!provider) return;
    try {
      await apiFetch(`/api/admin/providers/${encodeURIComponent(provider.id)}/keys`, {
        method: "DELETE",
        body: JSON.stringify({}),
      });
      notify("success", "All keys cleared");
      await loadAll();
    } catch (err: any) {
      notify("error", err.message || "Failed to clear keys");
    }
  };

  const handleRemoveAgyAccount = async (id?: string, all = false) => {
    try {
      const query = all ? "?all=true" : `?id=${encodeURIComponent(id || "")}`;
      await apiFetch(`/api/admin/antigravity/accounts${query}`, { method: "DELETE" });
      notify("success", all ? "All Antigravity accounts removed" : "Account removed");
      await loadAll();
    } catch (err: any) {
      notify("error", err.message || "Failed to remove account");
    }
  };

  const handleSaveOAuthConfig = async () => {
    if (!oauthClientId.trim() || !oauthClientSecret.trim()) return;
    setSavingOauthCfg(true);
    try {
      await apiFetch("/api/admin/antigravity/config", {
        method: "POST",
        body: JSON.stringify({
          clientId: oauthClientId.trim(),
          clientSecret: oauthClientSecret.trim(),
        }),
      });
      notify("success", "OAuth client credentials saved");
      setOauthClientId("");
      setOauthClientSecret("");
      setOauthConfigOpen(false);
      await loadAll();
    } catch (err: any) {
      notify("error", err.message || "Failed to save OAuth config");
    } finally {
      setSavingOauthCfg(false);
    }
  };

  const handleSaveEndpoint = async () => {
    if (!provider) return;
    setSavingEndpoint(true);
    try {
      await apiFetch(`/api/admin/providers/${encodeURIComponent(provider.id)}/endpoint`, {
        method: "POST",
        body: JSON.stringify({ baseUrl: customBaseUrl.trim() }),
      });
      notify("success", "Endpoint updated");
      await loadAll();
    } catch (err: any) {
      notify("error", err.message || "Failed to update endpoint");
    } finally {
      setSavingEndpoint(false);
    }
  };

  const handleResetEndpoint = async () => {
    if (!provider) return;
    setSavingEndpoint(true);
    try {
      const res = await apiFetch<{ baseUrl: string }>(
        `/api/admin/providers/${encodeURIComponent(provider.id)}/endpoint`,
        { method: "DELETE" }
      );
      setCustomBaseUrl(res.baseUrl || "");
      notify("success", "Endpoint reset to default");
      await loadAll();
    } catch (err: any) {
      notify("error", err.message || "Failed to reset endpoint");
    } finally {
      setSavingEndpoint(false);
    }
  };

  const handleDeleteCustomProvider = async () => {
    if (!provider) return;
    try {
      await apiFetch(`/api/admin/providers/${encodeURIComponent(provider.id)}`, {
        method: "DELETE",
      });
      setConfirmDeleteProvider(false);
      notify("success", `Deleted provider ${provider.name}`);
      onBack();
    } catch (err: any) {
      notify("error", err.message || "Failed to delete provider");
    }
  };

  const handleSyncModels = async () => {
    if (!provider) return;
    setSyncing(true);
    try {
      const res = await apiFetch<{
        models: string[];
        source: string;
        discoverySupported: boolean;
        fetchError: string | null;
      }>(`/api/admin/providers/${encodeURIComponent(provider.id)}/fetch-models`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      setSyncInfo({
        source: res.source,
        discoverySupported: res.discoverySupported,
        fetchError: res.fetchError,
        models: res.models || [],
      });
      if (res.fetchError) {
        notify("warning", res.fetchError);
      } else {
        notify("success", `Discovered ${res.models?.length || 0} models (${res.source})`);
      }
    } catch (err: any) {
      notify("error", err.message || "Model discovery failed");
    } finally {
      setSyncing(false);
    }
  };

  const handleTestModels = async (modelsToTest?: string[]) => {
    if (!provider) return;
    setTesting(true);
    try {
      const res = await apiFetch<{ results: ModelTestResult[] }>(
        `/api/admin/providers/${encodeURIComponent(provider.id)}/test-models`,
        {
          method: "POST",
          body: JSON.stringify(modelsToTest ? { models: modelsToTest } : {}),
        }
      );
      const map: Record<string, ModelTestResult> = { ...testResults };
      for (const r of res.results || []) {
        map[r.model] = r;
      }
      setTestResults(map);
      const okCount = (res.results || []).filter((r) => r.success).length;
      notify("info", `Tested ${res.results?.length || 0} model(s): ${okCount} passed`);
    } catch (err: any) {
      notify("error", err.message || "Model test failed");
    } finally {
      setTesting(false);
    }
  };

  const handleAddModel = async (modelId?: string) => {
    if (!provider) return;
    const target = (modelId ?? newModel).trim();
    if (!target) return;
    try {
      await apiFetch(`/api/admin/providers/${encodeURIComponent(provider.id)}/models`, {
        method: "POST",
        body: JSON.stringify({ model: target }),
      });
      if (!modelId) setNewModel("");
      notify("success", `Added model ${target}`);
      await loadAll();
    } catch (err: any) {
      notify("error", err.message || "Failed to add model");
    }
  };

  const handleToggleModel = async (modelId: string, enabled: boolean) => {
    if (!provider) return;
    try {
      await apiFetch("/api/admin/models/toggle", {
        method: "POST",
        body: JSON.stringify({ provider: provider.id, model: modelId, enabled }),
      });
      setConfig((prev) =>
        prev
          ? {
              ...prev,
              modelStates: {
                ...prev.modelStates,
                [`${provider.id}/${modelId}`]: { enabled },
              },
            }
          : prev
      );
    } catch (err: any) {
      notify("error", err.message || "Failed to toggle model");
    }
  };

  const handleBatchToggleModels = async (enabled: boolean) => {
    if (!provider) return;
    const known = provider.allModels || provider.models || [];
    if (known.length === 0) return;
    setBatchToggling(true);
    try {
      for (const m of known) {
        const current = modelStates[`${provider.id}/${m}`]?.enabled !== false;
        if (current !== enabled) {
          await apiFetch("/api/admin/models/toggle", {
            method: "POST",
            body: JSON.stringify({ provider: provider.id, model: m, enabled }),
          });
        }
      }
      await loadAll();
      notify("success", enabled ? "All models enabled" : "All models disabled");
    } catch (err: any) {
      notify("error", err.message || "Failed to update models");
    } finally {
      setBatchToggling(false);
    }
  };

  const handleCopyModel = async (modelId: string) => {
    if (!provider) return;
    const full = modelId.startsWith(`${provider.id}/`) ? modelId : `${provider.id}/${modelId}`;
    try {
      await navigator.clipboard.writeText(full);
      setCopiedModel(modelId);
      setTimeout(() => setCopiedModel(""), 1600);
    } catch {
      notify("warning", "Clipboard access blocked");
    }
  };

  const displayedModels = useMemo(() => {
    if (!provider) return [];
    const all = Array.from(
      new Set([...(provider.allModels || provider.models || []), ...(syncInfo?.models || [])])
    );
    const q = modelSearch.trim().toLowerCase();
    if (!q) return all;
    return all.filter((m) => m.toLowerCase().includes(q));
  }, [provider, syncInfo, modelSearch]);

  if (loading) {
    return <div className="py-12 text-center text-sm text-text-muted">{t("common.loading")}</div>;
  }

  if (!provider) {
    return (
      <Card>
        <div className="py-8 text-center space-y-3">
          <p className="text-sm text-text-muted">Provider "{providerId}" not found.</p>
          <Button size="sm" variant="secondary" icon="arrow_back" onClick={onBack}>
            {t("providers.backToProviders")}
          </Button>
        </div>
      </Card>
    );
  }

  const connectionCount = isAntigravity
    ? Math.max(provider.keyCount, agyStatus?.accountCount || 0)
    : provider.keyCount;
  const isKeyless = provider.id === "cloudflare-ai" || provider.id === "pollinations";

  return (
    <div className="flex flex-col gap-6">
      {/* Header */}
      <div className="flex flex-col gap-4">
        <div>
          <button
            type="button"
            onClick={onBack}
            className="inline-flex items-center gap-1.5 text-sm text-text-muted hover:text-primary transition-colors cursor-pointer"
          >
            <span className="material-symbols-outlined text-[18px]">arrow_back</span>
            <span>{t("providers.backToProviders")}</span>
          </button>
        </div>

        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-center gap-4 min-w-0">
            <ProviderIcon providerId={provider.id} size={48} />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-xl sm:text-2xl font-bold text-text-main truncate">
                  {provider.name}
                </h1>
                {provider.authType === "oauth" && (
                  <Badge variant="primary" size="sm">
                    OAuth
                  </Badge>
                )}
                {!provider.isBuiltIn && (
                  <Badge variant="info" size="sm">
                    {provider.protocol}
                  </Badge>
                )}
              </div>
              <p className="text-xs sm:text-sm text-text-muted mt-0.5">
                <span className="font-mono">{provider.id}</span>
                {" · "}
                {isKeyless && connectionCount === 0
                  ? "Native / Keyless"
                  : `${connectionCount} connection${connectionCount === 1 ? "" : "s"}`}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            <Toggle
              checked={provider.enabled}
              label={provider.enabled ? t("common.enabled") : t("common.disabled")}
              onChange={handleToggleProvider}
            />
          </div>
        </div>
      </div>

      {/* Connections Card */}
      <Card
        title={t("providers.connections")}
        icon={isAntigravity ? "verified_user" : "key"}
        action={
          isAntigravity ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant="ghost"
                icon="tune"
                onClick={() => setOauthConfigOpen(true)}
              >
                {t("providers.oauthConfig")}
              </Button>
              {(agyStatus?.accounts.length || 0) > 0 && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-red-500"
                  onClick={() => handleRemoveAgyAccount(undefined, true)}
                >
                  {t("providers.removeAllAccounts")}
                </Button>
              )}
              <Button size="sm" icon="add" onClick={() => setOauthModalOpen(true)}>
                {t("common.add")}
              </Button>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              {provider.keys.length > 0 && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-red-500"
                  onClick={handleClearAllKeys}
                >
                  {t("providers.clearAllKeys")}
                </Button>
              )}
              <Button
                size="sm"
                icon="add"
                onClick={() => setShowAddKeys((prev) => !prev)}
              >
                {t("common.add")}
              </Button>
            </div>
          )
        }
      >
        {isAntigravity ? (
          !agyStatus || agyStatus.accounts.length === 0 ? (
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 py-3 px-4 rounded-xl border border-dashed border-border">
              <div className="flex items-center gap-3">
                <div className="inline-flex items-center justify-center w-9 h-9 rounded-full bg-primary/10 text-primary shrink-0">
                  <span className="material-symbols-outlined text-[18px]">lock</span>
                </div>
                <div>
                  <p className="text-sm text-text-main font-medium">{t("providers.noAccounts")}</p>
                  {agyStatus?.maskedClientId && (
                    <p className="text-xs font-mono text-text-muted">
                      Client: {agyStatus.maskedClientId}
                    </p>
                  )}
                </div>
              </div>
              <Button size="sm" icon="login" onClick={() => setOauthModalOpen(true)}>
                {t("providers.connectGoogle")}
              </Button>
            </div>
          ) : (
            <div className="flex flex-col gap-2.5">
              {agyStatus.maskedClientId && (
                <p className="text-xs text-text-muted">
                  OAuth Client: <code className="font-mono">{agyStatus.maskedClientId}</code>
                </p>
              )}
              <div className="divide-y divide-border-subtle border border-border-subtle rounded-xl">
                {agyStatus.accounts.map((acc) => (
                  <div
                    key={acc.id}
                    className="flex items-center justify-between gap-3 px-3.5 py-3"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <ProviderIcon providerId="antigravity" size={28} />
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-sm font-medium text-text-main truncate">
                            {acc.email || `Account #${acc.index + 1}`}
                          </span>
                          <Badge variant="success" size="sm" dot>
                            {t("common.active")}
                          </Badge>
                        </div>
                        <div className="text-xs font-mono text-text-muted truncate">
                          {acc.projectId} · {acc.maskedToken}
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleRemoveAgyAccount(acc.id)}
                      className="p-1.5 rounded-lg text-text-muted hover:text-red-500 hover:bg-red-500/10 transition-colors shrink-0 cursor-pointer"
                      title={t("common.remove")}
                    >
                      <span className="material-symbols-outlined text-[18px]">delete</span>
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )
        ) : (
          <div className="flex flex-col gap-4">
            {isKeyless && provider.keys.length === 0 && !showAddKeys && (
              <div className="flex items-center gap-2.5 px-3.5 py-2.5 rounded-xl bg-primary/8 border border-primary/20 text-xs text-text-muted">
                <span className="material-symbols-outlined text-primary text-[16px]">info</span>
                <span>
                  {provider.id === "cloudflare-ai"
                    ? "Uses native Cloudflare Workers AI binding (env.AI) — no API key required."
                    : "Works keyless by default. You can optionally add API keys for higher rate limits."}
                </span>
              </div>
            )}

            {(showAddKeys || (!isKeyless && provider.keys.length === 0)) && (
              <div className="flex flex-col gap-2 p-3.5 rounded-xl bg-surface-2/50 border border-border-subtle">
                <label className="text-xs font-medium text-text-main">
                  {t("providers.addKeysLabel")}
                </label>
                <textarea
                  rows={3}
                  placeholder="sk-..., gsk_..., AIza..."
                  value={newKeysText}
                  onChange={(e) => setNewKeysText(e.target.value)}
                  className="w-full py-2 px-3 text-sm font-mono text-text-main bg-surface rounded-[10px] border border-border-subtle focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                />
                <div className="flex items-center gap-2">
                  <Button
                    size="sm"
                    icon="add"
                    onClick={handleAddKeys}
                    loading={savingKeys}
                    disabled={!newKeysText.trim()}
                  >
                    {t("providers.addKeysBtn")}
                  </Button>
                  {showAddKeys && (
                    <Button size="sm" variant="ghost" onClick={() => setShowAddKeys(false)}>
                      {t("common.cancel")}
                    </Button>
                  )}
                </div>
              </div>
            )}

            {provider.keys.length > 0 ? (
              <div className="divide-y divide-border-subtle border border-border-subtle rounded-xl">
                {provider.keys.map((masked, idx) => (
                  <div
                    key={`${masked}-${idx}`}
                    className="flex items-center justify-between px-3.5 py-2.5"
                  >
                    <div className="flex items-center gap-2.5">
                      <span className="text-xs text-text-muted font-mono">#{idx + 1}</span>
                      <code className="text-xs sm:text-sm font-mono text-text-main">{masked}</code>
                      <Badge variant="success" size="sm" dot>
                        {t("common.active")}
                      </Badge>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleRemoveKeyIndex(idx)}
                      className="p-1.5 rounded-lg text-text-muted hover:text-red-500 hover:bg-red-500/10 transition-colors cursor-pointer"
                      title={t("common.remove")}
                    >
                      <span className="material-symbols-outlined text-[18px]">delete</span>
                    </button>
                  </div>
                ))}
              </div>
            ) : (
              !isKeyless && (
                <p className="text-xs text-text-muted">{t("providers.noKeysStored")}</p>
              )
            )}
          </div>
        )}
      </Card>

      {/* Endpoint Card */}
      <Card title={t("providers.endpoint")} icon="link">
        <div className="flex flex-col gap-4">
          <Input
            label={t("providers.customEndpointLabel")}
            placeholder={provider.defaultBaseUrl || "https://api.example.com/v1"}
            hint={provider.defaultBaseUrl ? `Default: ${provider.defaultBaseUrl}` : undefined}
            value={customBaseUrl}
            onChange={(e) => setCustomBaseUrl(e.target.value)}
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Button size="sm" onClick={handleSaveEndpoint} loading={savingEndpoint}>
                {t("common.save")}
              </Button>
              {provider.hasCustomEndpoint && (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={handleResetEndpoint}
                  loading={savingEndpoint}
                >
                  {t("providers.resetEndpoint")}
                </Button>
              )}
            </div>
            {!provider.isBuiltIn && (
              <Button
                size="sm"
                variant="danger"
                icon="delete"
                onClick={() => setConfirmDeleteProvider(true)}
              >
                {t("providers.deleteProvider")}
              </Button>
            )}
          </div>
        </div>
      </Card>

      {/* Available Models Card */}
      <Card
        title={`${t("providers.availableModels")} (${displayedModels.length})`}
        icon="smart_toy"
        action={
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="secondary"
              icon="sync"
              onClick={handleSyncModels}
              loading={syncing}
            >
              {t("providers.syncModels")}
            </Button>
            <Button
              size="sm"
              variant="primary"
              icon="play_arrow"
              onClick={() => handleTestModels()}
              loading={testing}
            >
              {t("providers.testModels")}
            </Button>
            {(provider.allModels || provider.models || []).length > 0 && (
              <>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => handleBatchToggleModels(true)}
                  disabled={batchToggling}
                >
                  {t("providers.enableAll")}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => handleBatchToggleModels(false)}
                  disabled={batchToggling}
                >
                  {t("providers.disableAll")}
                </Button>
              </>
            )}
          </div>
        }
      >
        <div className="flex flex-col gap-4">
          {syncInfo && (
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={syncInfo.source === "upstream" ? "success" : "default"} size="sm">
                {syncInfo.source} · {syncInfo.models.length}
              </Badge>
              {syncInfo.fetchError && (
                <span className="text-xs text-amber-600 dark:text-amber-400">
                  {syncInfo.fetchError}
                </span>
              )}
            </div>
          )}

          <div className="flex flex-col sm:flex-row gap-2">
            <Input
              className="sm:w-64"
              icon="search"
              placeholder={t("common.search")}
              value={modelSearch}
              onChange={(e) => setModelSearch(e.target.value)}
            />
            <div className="flex items-center gap-2 flex-1">
              <Input
                className="flex-1"
                placeholder={t("providers.addModelPlaceholder")}
                value={newModel}
                onChange={(e) => setNewModel(e.target.value)}
              />
              <Button
                size="md"
                icon="add"
                onClick={() => handleAddModel()}
                disabled={!newModel.trim()}
              >
                {t("common.add")}
              </Button>
            </div>
          </div>

          <div className="divide-y divide-border-subtle border border-border-subtle rounded-xl">
            {displayedModels.length === 0 ? (
              <div className="p-6 text-center text-xs text-text-muted">No models listed.</div>
            ) : (
              displayedModels.map((m) => {
                const isKnown = (provider.allModels || provider.models || []).includes(m);
                const isEnabled = modelStates[`${provider.id}/${m}`]?.enabled !== false;
                const tr = testResults[m];
                const isCopied = copiedModel === m;

                return (
                  <div
                    key={m}
                    className={`px-3.5 py-2.5 flex items-center justify-between gap-3 ${
                      isKnown && !isEnabled ? "opacity-60" : ""
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <code className="text-xs sm:text-sm font-mono text-text-main truncate">
                          {m}
                        </code>
                        {!isKnown && (
                          <Badge variant="info" size="sm">
                            discovered
                          </Badge>
                        )}
                        {tr && (
                          <Badge variant={tr.success ? "success" : "error"} size="sm">
                            {tr.success ? `${tr.latency_ms}ms` : `${tr.status} ${tr.classification}`}
                          </Badge>
                        )}
                      </div>
                      {tr?.output && (
                        <p className="text-[11px] text-text-muted truncate mt-0.5">{tr.output}</p>
                      )}
                      {tr?.error && (
                        <p className="text-[11px] text-red-500 truncate mt-0.5">{tr.error}</p>
                      )}
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => handleCopyModel(m)}
                        className="p-1.5 rounded-lg text-text-muted hover:text-primary hover:bg-surface-2 transition-colors cursor-pointer"
                        title={t("common.copy")}
                      >
                        <span className="material-symbols-outlined text-[16px]">
                          {isCopied ? "check" : "content_copy"}
                        </span>
                      </button>
                      <Button
                        size="xs"
                        variant="ghost"
                        icon="bolt"
                        onClick={() => handleTestModels([m])}
                        disabled={testing}
                        title="Test model"
                      />
                      {isKnown ? (
                        <Toggle
                          size="sm"
                          checked={isEnabled}
                          onChange={(val) => handleToggleModel(m, val)}
                        />
                      ) : (
                        <Button size="xs" variant="secondary" onClick={() => handleAddModel(m)}>
                          {t("common.add")}
                        </Button>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </Card>

      {/* Antigravity OAuth Modal */}
      {isAntigravity && (
        <OAuthModal
          isOpen={oauthModalOpen}
          onClose={() => setOauthModalOpen(false)}
          onSuccess={loadAll}
          providerName={provider.name}
        />
      )}

      {/* Custom OAuth Client Config Modal */}
      {isAntigravity && (
        <Modal
          isOpen={oauthConfigOpen}
          onClose={() => setOauthConfigOpen(false)}
          title={t("providers.oauthConfig")}
          footer={
            <>
              <Button variant="ghost" onClick={() => setOauthConfigOpen(false)}>
                {t("common.cancel")}
              </Button>
              <Button
                onClick={handleSaveOAuthConfig}
                loading={savingOauthCfg}
                disabled={!oauthClientId.trim() || !oauthClientSecret.trim()}
              >
                {t("common.save")}
              </Button>
            </>
          }
        >
          <div className="flex flex-col gap-4">
            <Input
              label="Google OAuth Client ID"
              placeholder="...apps.googleusercontent.com"
              value={oauthClientId}
              onChange={(e) => setOauthClientId(e.target.value)}
            />
            <Input
              label="Google OAuth Client Secret"
              type="password"
              placeholder="GOCSPX-..."
              value={oauthClientSecret}
              onChange={(e) => setOauthClientSecret(e.target.value)}
            />
          </div>
        </Modal>
      )}

      {/* Delete Custom Provider Confirm */}
      <ConfirmModal
        isOpen={confirmDeleteProvider}
        onClose={() => setConfirmDeleteProvider(false)}
        onConfirm={handleDeleteCustomProvider}
        title={t("providers.deleteProvider")}
        message={`Delete custom provider "${provider.name}" and all its stored keys?`}
        confirmText={t("common.delete")}
        cancelText={t("common.cancel")}
      />
    </div>
  );
}
