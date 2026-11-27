import { useEffect, useState } from "react";
import { apiFetch, type ModelTestResult, type ProviderItem } from "@web/lib/api";
import { useI18n } from "@web/i18n";
import { useToast } from "@web/lib/toast";
import Modal, { ConfirmModal } from "@web/components/ui/Modal";
import SegmentedControl from "@web/components/ui/SegmentedControl";
import Button from "@web/components/ui/Button";
import Input from "@web/components/ui/Input";
import Badge from "@web/components/ui/Badge";
import Toggle from "@web/components/ui/Toggle";
import ProviderIcon from "@web/components/ui/ProviderIcon";

export default function ProviderDetailModal({
  provider,
  modelStates,
  isOpen,
  onClose,
  onUpdated,
}: {
  provider: ProviderItem | null;
  modelStates: Record<string, { enabled: boolean }>;
  isOpen: boolean;
  onClose: () => void;
  onUpdated: () => Promise<void>;
}) {
  const { t } = useI18n();
  const { notify } = useToast();

  const [tab, setTab] = useState<"keys" | "models" | "endpoint">("keys");
  const [newKeysText, setNewKeysText] = useState("");
  const [savingKeys, setSavingKeys] = useState(false);

  const [customBaseUrl, setCustomBaseUrl] = useState("");
  const [savingEndpoint, setSavingEndpoint] = useState(false);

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
  const [confirmDeleteProvider, setConfirmDeleteProvider] = useState(false);

  useEffect(() => {
    if (provider) {
      setCustomBaseUrl(provider.baseUrl || "");
      setNewKeysText("");
      setNewModel("");
      setSyncInfo(null);
      setTestResults({});
      setTab("keys");
    }
  }, [provider?.id, isOpen]);

  if (!provider) return null;

  const handleAddKeys = async () => {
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
      notify("success", `Added ${keys.length} key(s)`);
      await onUpdated();
    } catch (err: any) {
      notify("error", err.message || "Failed to add keys");
    } finally {
      setSavingKeys(false);
    }
  };

  const handleRemoveKeyIndex = async (index: number) => {
    try {
      await apiFetch(`/api/admin/providers/${encodeURIComponent(provider.id)}/keys`, {
        method: "DELETE",
        body: JSON.stringify({ index }),
      });
      notify("success", "Key removed");
      await onUpdated();
    } catch (err: any) {
      notify("error", err.message || "Failed to remove key");
    }
  };

  const handleClearAllKeys = async () => {
    try {
      await apiFetch(`/api/admin/providers/${encodeURIComponent(provider.id)}/keys`, {
        method: "DELETE",
        body: JSON.stringify({}),
      });
      notify("success", "All keys cleared");
      await onUpdated();
    } catch (err: any) {
      notify("error", err.message || "Failed to clear keys");
    }
  };

  const handleSaveEndpoint = async () => {
    setSavingEndpoint(true);
    try {
      await apiFetch(`/api/admin/providers/${encodeURIComponent(provider.id)}/endpoint`, {
        method: "POST",
        body: JSON.stringify({ baseUrl: customBaseUrl.trim() }),
      });
      notify("success", "Endpoint updated");
      await onUpdated();
    } catch (err: any) {
      notify("error", err.message || "Failed to update endpoint");
    } finally {
      setSavingEndpoint(false);
    }
  };

  const handleResetEndpoint = async () => {
    setSavingEndpoint(true);
    try {
      const res = await apiFetch<{ baseUrl: string }>(
        `/api/admin/providers/${encodeURIComponent(provider.id)}/endpoint`,
        { method: "DELETE" }
      );
      setCustomBaseUrl(res.baseUrl || "");
      notify("success", "Endpoint reset to default");
      await onUpdated();
    } catch (err: any) {
      notify("error", err.message || "Failed to reset endpoint");
    } finally {
      setSavingEndpoint(false);
    }
  };

  const handleSyncModels = async () => {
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
    const target = (modelId ?? newModel).trim();
    if (!target) return;
    try {
      await apiFetch(`/api/admin/providers/${encodeURIComponent(provider.id)}/models`, {
        method: "POST",
        body: JSON.stringify({ model: target }),
      });
      if (!modelId) setNewModel("");
      notify("success", `Added model ${target}`);
      await onUpdated();
    } catch (err: any) {
      notify("error", err.message || "Failed to add model");
    }
  };

  const handleToggleModel = async (modelId: string, enabled: boolean) => {
    try {
      await apiFetch("/api/admin/models/toggle", {
        method: "POST",
        body: JSON.stringify({ provider: provider.id, model: modelId, enabled }),
      });
      await onUpdated();
    } catch (err: any) {
      notify("error", err.message || "Failed to toggle model");
    }
  };

  const handleRemoveModel = async (modelId: string) => {
    try {
      await apiFetch(`/api/admin/providers/${encodeURIComponent(provider.id)}/models`, {
        method: "DELETE",
        body: JSON.stringify({ model: modelId }),
      });
      notify("success", `Removed ${modelId}`);
      await onUpdated();
    } catch (err: any) {
      notify("error", err.message || "Failed to remove model");
    }
  };

  const handleDeleteCustomProvider = async () => {
    try {
      await apiFetch(`/api/admin/providers/${encodeURIComponent(provider.id)}`, {
        method: "DELETE",
      });
      setConfirmDeleteProvider(false);
      notify("success", `Deleted provider ${provider.name}`);
      await onUpdated();
      onClose();
    } catch (err: any) {
      notify("error", err.message || "Failed to delete provider");
    }
  };

  const displayedModels = Array.from(
    new Set([...(provider.allModels || provider.models || []), ...(syncInfo?.models || [])])
  );

  return (
    <>
      <Modal isOpen={isOpen} onClose={onClose} title={provider.name} size="2xl">
        <div className="flex flex-col gap-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <ProviderIcon providerId={provider.id} size={36} />
              <div>
                <div className="flex items-center gap-2">
                  <span className="font-semibold text-text-main">{provider.name}</span>
                  <Badge variant={provider.freeTier ? "success" : "default"} size="sm">
                    {provider.freeTier ? t("common.freeTier") : t("common.paid")}
                  </Badge>
                  <Badge variant="info" size="sm">
                    {provider.authType}
                  </Badge>
                </div>
                <p className="text-xs font-mono text-text-muted">{provider.id}</p>
              </div>
            </div>

            <SegmentedControl
              size="sm"
              value={tab}
              onChange={(v) => setTab(v as "keys" | "models" | "endpoint")}
              options={[
                { value: "keys", label: t("providers.tabKeys"), icon: "key" },
                { value: "models", label: t("providers.tabModels"), icon: "smart_toy" },
                { value: "endpoint", label: t("providers.tabEndpoint"), icon: "link" },
              ]}
            />
          </div>

          {tab === "keys" && (
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-2">
                <label className="text-sm font-medium text-text-main">
                  {t("providers.addKeysLabel")}
                </label>
                <textarea
                  rows={3}
                  placeholder="sk-..., gsk_..., AIza..."
                  value={newKeysText}
                  onChange={(e) => setNewKeysText(e.target.value)}
                  className="w-full py-2.5 px-3 text-sm font-mono text-text-main bg-surface-2 rounded-[10px] border border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                />
                <div className="flex items-center justify-between gap-2">
                  <Button
                    size="sm"
                    icon="add"
                    onClick={handleAddKeys}
                    loading={savingKeys}
                    disabled={!newKeysText.trim()}
                  >
                    {t("providers.addKeysBtn")}
                  </Button>
                  {provider.keys.length > 0 && (
                    <Button size="sm" variant="ghost" className="text-red-500" onClick={handleClearAllKeys}>
                      {t("providers.clearAllKeys")}
                    </Button>
                  )}
                </div>
              </div>

              <div className="border-t border-border-subtle pt-3">
                {provider.keys.length === 0 ? (
                  <p className="text-xs text-text-muted">{t("providers.noKeysStored")}</p>
                ) : (
                  <div className="flex flex-col gap-2">
                    {provider.keys.map((masked, idx) => (
                      <div
                        key={`${masked}-${idx}`}
                        className="flex items-center justify-between px-3 py-2 rounded-lg bg-bg border border-border-subtle"
                      >
                        <div className="flex items-center gap-2">
                          <span className="text-xs text-text-muted">#{idx + 1}</span>
                          <code className="text-xs font-mono text-text-main">{masked}</code>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleRemoveKeyIndex(idx)}
                          className="p-1 rounded text-text-muted hover:text-red-500 hover:bg-red-500/10 transition-colors"
                          title={t("common.remove")}
                        >
                          <span className="material-symbols-outlined text-[16px]">delete</span>
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {tab === "models" && (
            <div className="flex flex-col gap-4">
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" variant="secondary" icon="sync" onClick={handleSyncModels} loading={syncing}>
                  {t("providers.syncModels")}
                </Button>
                <Button size="sm" variant="primary" icon="play_arrow" onClick={() => handleTestModels()} loading={testing}>
                  {t("providers.testModels")}
                </Button>
                {syncInfo && (
                  <Badge variant={syncInfo.source === "upstream" ? "success" : "default"} size="sm">
                    {syncInfo.source} · {syncInfo.models.length}
                  </Badge>
                )}
              </div>

              {syncInfo?.fetchError && (
                <p className="text-xs text-amber-600 dark:text-amber-400 bg-amber-500/10 px-3 py-2 rounded-lg">
                  {syncInfo.fetchError}
                </p>
              )}

              <div className="flex items-center gap-2">
                <Input
                  className="flex-1"
                  placeholder={t("providers.addModelPlaceholder")}
                  value={newModel}
                  onChange={(e) => setNewModel(e.target.value)}
                />
                <Button size="md" icon="add" onClick={() => handleAddModel()} disabled={!newModel.trim()}>
                  {t("common.add")}
                </Button>
              </div>

              <div className="max-h-72 overflow-y-auto custom-scrollbar divide-y divide-border-subtle border border-border-subtle rounded-xl">
                {displayedModels.length === 0 ? (
                  <div className="p-6 text-center text-xs text-text-muted">No models listed.</div>
                ) : (
                  displayedModels.map((m) => {
                    const isKnown = (provider.allModels || provider.models || []).includes(m);
                    const isEnabled = modelStates[`${provider.id}/${m}`]?.enabled !== false;
                    const tr = testResults[m];
                    return (
                      <div key={m} className="px-3 py-2.5 flex items-center justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2 flex-wrap">
                            <code className="text-xs font-mono text-text-main truncate">{m}</code>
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

                        <div className="flex items-center gap-1.5 shrink-0">
                          <Button
                            size="xs"
                            variant="ghost"
                            icon="bolt"
                            onClick={() => handleTestModels([m])}
                            disabled={testing}
                            title="Test model"
                          />
                          {isKnown ? (
                            <>
                              <Toggle
                                size="sm"
                                checked={isEnabled}
                                onChange={(val) => handleToggleModel(m, val)}
                              />
                              <button
                                type="button"
                                onClick={() => handleRemoveModel(m)}
                                className="p-1 rounded text-text-muted hover:text-red-500 hover:bg-red-500/10"
                                title={t("common.remove")}
                              >
                                <span className="material-symbols-outlined text-[16px]">close</span>
                              </button>
                            </>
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
          )}

          {tab === "endpoint" && (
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
                    <Button size="sm" variant="secondary" onClick={handleResetEndpoint} loading={savingEndpoint}>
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
          )}
        </div>
      </Modal>

      <ConfirmModal
        isOpen={confirmDeleteProvider}
        onClose={() => setConfirmDeleteProvider(false)}
        onConfirm={handleDeleteCustomProvider}
        title={t("providers.deleteProvider")}
        message={`Delete custom provider "${provider.name}" and all its stored keys?`}
        confirmText={t("common.delete")}
        cancelText={t("common.cancel")}
      />
    </>
  );
}
