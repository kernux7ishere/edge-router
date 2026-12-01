import { useCallback, useEffect, useMemo, useState } from "react";
import {
  apiFetch,
  type AdminConfigResponse,
  type AntigravityAccount,
  type AntigravityStatusResponse,
  type ModelTestResult,
  type ProviderCredentialItem,
  type ProviderItem,
  type ProxyPool,
} from "@web/lib/api";
import { useI18n } from "@web/i18n";
import { useToast } from "@web/lib/toast";
import { sortModelsByEnabled } from "@web/lib/availableModels";
import Card from "@web/components/ui/Card";
import Button from "@web/components/ui/Button";
import Input from "@web/components/ui/Input";
import Badge from "@web/components/ui/Badge";
import Toggle from "@web/components/ui/Toggle";
import Modal, { ConfirmModal } from "@web/components/ui/Modal";
import ProviderIcon from "@web/components/ui/ProviderIcon";
import OAuthModal from "@web/components/providers/OAuthModal";
import AddApiKeyModal from "@web/components/providers/AddApiKeyModal";
import EditConnectionModal, { type EditableConnection } from "@web/components/providers/EditConnectionModal";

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
  const [proxyPools, setProxyPools] = useState<ProxyPool[]>([]);
  const [proxyAssignment, setProxyAssignment] = useState<{ poolId: string; strategy: "none" | "round-robin" | "random" } | null>(null);
  const [savingProxyAssignment, setSavingProxyAssignment] = useState(false);
  const [keyStrategy, setKeyStrategy] = useState<"priority" | "round-robin" | "random" | "least-used">("priority");
  const [savingKeyStrategy, setSavingKeyStrategy] = useState(false);
  const [agyStatus, setAgyStatus] = useState<AntigravityStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);

  // API Keys modals
  const [addKeyModalOpen, setAddKeyModalOpen] = useState(false);
  const [editingConnection, setEditingConnection] = useState<EditableConnection | null>(null);
  const [deleteConnectionTarget, setDeleteConnectionTarget] = useState<
    | { kind: "key"; index: number; name: string }
    | { kind: "agy"; id: string; name: string }
    | null
  >(null);
  const [deletingConnection, setDeletingConnection] = useState(false);

  // Antigravity OAuth state
  const [oauthModalOpen, setOauthModalOpen] = useState(false);
  const [oauthConfigOpen, setOauthConfigOpen] = useState(false);
  const [oauthClientId, setOauthClientId] = useState("");
  const [oauthClientSecret, setOauthClientSecret] = useState("");
  const [savingOauthCfg, setSavingOauthCfg] = useState(false);

  // Endpoint state
  const [customBaseUrl, setCustomBaseUrl] = useState("");
  const [proxyUrl, setProxyUrl] = useState("");
  const [savingEndpoint, setSavingEndpoint] = useState(false);
  const [savingProxy, setSavingProxy] = useState(false);
  const [confirmDeleteProvider, setConfirmDeleteProvider] = useState(false);
  const [refreshingIcon, setRefreshingIcon] = useState(false);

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
  const [testingModelId, setTestingModelId] = useState<string | null>(null);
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
  setProxyPools(cfgRes.proxyPools || []);
  setProxyAssignment(cfgRes.proxyAssignments?.[providerId] || null);
  const provForKey = cfgRes.providers.find((p) => p.id === providerId);
  setKeyStrategy((provForKey?.keyStrategy as any) || "priority");
      if (agyRes) setAgyStatus(agyRes);
      onConfigLoaded?.(cfgRes);
      const found = cfgRes.providers.find((p) => p.id === providerId);
      if (found) {
        setCustomBaseUrl(found.baseUrl || "");
        setProxyUrl(found.proxyUrl || "");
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
    setAddKeyModalOpen(false);
    setEditingConnection(null);
    loadAll();
  }, [providerId, loadAll]);

  const provider: ProviderItem | null = useMemo(
    () => config?.providers.find((p) => p.id === providerId) || null,
    [config, providerId]
  );

  const modelStates = config?.modelStates || {};

  const sortedCredentials: ProviderCredentialItem[] = useMemo(() => {
    if (!provider) return [];
    const list: ProviderCredentialItem[] =
      provider.credentials && provider.credentials.length > 0
        ? provider.credentials
        : (provider.keys || []).map((maskedKey, idx) => ({
            id: `idx_${idx}`,
            index: idx,
            name: `Key #${idx + 1}`,
            maskedKey,
            priority: idx + 1,
            enabled: true,
          }));
    return list.toSorted((a, b) => (a.priority ?? 1) - (b.priority ?? 1) || a.index - b.index);
  }, [provider]);

  const sortedAgyAccounts: AntigravityAccount[] = useMemo(() => {
    const list = agyStatus?.accounts || [];
    return list.toSorted(
      (a, b) => (a.priority ?? a.index + 1) - (b.priority ?? b.index + 1) || a.index - b.index
    );
  }, [agyStatus]);

  const handleToggleProvider = async (enabled: boolean) => {
  if (!provider) return;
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


  const handleRefreshIcon = async () => {
    if (!provider) return;
    setRefreshingIcon(true);
    try {
      const res = await apiFetch<{ ok: boolean; iconUpdatedAt?: number; error?: string }>(
        `/api/admin/providers/${encodeURIComponent(provider.id)}/icon`,
        { method: "POST", body: JSON.stringify({}) }
      );
      if (!res.ok) throw new Error(res.error || t("providers.iconFetchFailed"));
      notify("success", t("providers.iconRefreshed"));
      await loadAll();
    } catch (err: any) {
      notify("error", err.message || t("providers.iconFetchFailed"));
    } finally {
      setRefreshingIcon(false);
    }
  };

  const handleToggleCredential = async (
  target: { id: string; index: number },
  enabled: boolean
  ) => {
  if (!provider) return;
  // Optimistic: update the local config immediately instead of refetching.
  const patch = (next: boolean) =>
  setConfig((prev) =>
  prev
  ? {
  ...prev,
  providers: prev.providers.map((p) =>
  p.id !== provider.id
  ? p
  : {
  ...p,
  credentials: (p.credentials || []).map((c: any) =>
  c.id === target.id || c.index === target.index ? { ...c, enabled: next } : c
  ),
  }
  ),
  }
  : prev
  );
  patch(enabled);
  try {
  await apiFetch(`/api/admin/providers/${encodeURIComponent(provider.id)}/keys`, {
  method: "PATCH",
  body: JSON.stringify({ id: target.id, index: target.index, enabled }),
  });
  } catch (err: any) {
  patch(!enabled);
  notify("error", err.message || "Failed to update connection");
  }
  };


  const handleSwapPriority = async (
    items: Array<{ id: string; index: number; priority?: number }>,
    posA: number,
    posB: number
  ) => {
    if (!provider || posA < 0 || posB < 0 || posA >= items.length || posB >= items.length) return;
    const reordered = [...items];
    [reordered[posA], reordered[posB]] = [reordered[posB], reordered[posA]];
    const payload = reordered.map((item, idx) => ({
      id: item.id,
      index: item.index,
      priority: idx + 1,
    }));
    try {
      await apiFetch(`/api/admin/providers/${encodeURIComponent(provider.id)}/keys`, {
        method: "PATCH",
        body: JSON.stringify({ reorder: payload }),
      });
      await loadAll();
    } catch (err: any) {
      notify("error", err.message || "Failed to reorder priority");
    }
  };

  const handleConfirmDeleteConnection = async () => {
    if (!deleteConnectionTarget || !provider) return;
    setDeletingConnection(true);
    try {
      if (deleteConnectionTarget.kind === "agy") {
        await apiFetch(
          `/api/admin/antigravity/accounts?id=${encodeURIComponent(deleteConnectionTarget.id)}`,
          { method: "DELETE" }
        );
        notify("success", "Account removed");
      } else {
        await apiFetch(`/api/admin/providers/${encodeURIComponent(provider.id)}/keys`, {
          method: "DELETE",
          body: JSON.stringify({ index: deleteConnectionTarget.index }),
        });
        notify("success", "Key removed");
      }
      setDeleteConnectionTarget(null);
      await loadAll();
    } catch (err: any) {
      notify("error", err.message || "Failed to remove connection");
    } finally {
      setDeletingConnection(false);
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

  const handleSaveProxy = async () => {
    if (!provider) return;
    setSavingProxy(true);
    try {
      const res = await apiFetch<{ proxyUrl: string }>(
        `/api/admin/providers/${encodeURIComponent(provider.id)}/proxy`,
        {
          method: "POST",
          body: JSON.stringify({ proxyUrl: proxyUrl.trim() }),
        }
      );
      setProxyUrl(res.proxyUrl || "");
      notify("success", res.proxyUrl ? "Proxy enabled for this provider" : "Proxy disabled");
      await loadAll();
    } catch (err: any) {
      notify("error", err.message || "Failed to save proxy");
    } finally {
      setSavingProxy(false);
    }
  };

  const handleResetProxy = async () => {
    if (!provider) return;
    setSavingProxy(true);
    try {
      await apiFetch(`/api/admin/providers/${encodeURIComponent(provider.id)}/proxy`, {
        method: "DELETE",
      });
      setProxyUrl("");
      notify("success", "Proxy cleared");
      await loadAll();
    } catch (err: any) {
      notify("error", err.message || "Failed to clear proxy");
    } finally {
      setSavingProxy(false);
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
        synced?: boolean;
      }>(`/api/admin/providers/${encodeURIComponent(provider.id)}/fetch-models`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      if (res.synced || res.source === "upstream") {
        setSyncInfo({
          source: res.source,
          discoverySupported: res.discoverySupported,
          fetchError: null,
          models: [],
        });
        await loadAll();
        notify("success", `Synced ${res.models?.length || 0} models from upstream`);
      } else {
        setSyncInfo({
          source: res.source,
          discoverySupported: res.discoverySupported,
          fetchError: res.fetchError,
          models: [],
        });
        if (res.fetchError) {
          notify("warning", res.fetchError);
        } else {
          notify("info", `Catalog has ${res.models?.length || 0} models (${res.source})`);
        }
      }
    } catch (err: any) {
      notify("error", err.message || "Model discovery failed");
    } finally {
      setSyncing(false);
    }
  };

  const handleTestModels = async (modelsToTest?: string[]) => {
    if (!provider) return;
    const singleModel = modelsToTest?.length === 1 ? modelsToTest[0] : null;
    if (singleModel) setTestingModelId(singleModel);
    else setTesting(true);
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
      setTestingModelId(null);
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
    const filtered = q
      ? all.filter((m) => {
          const full = m.startsWith(`${provider.id}/`) ? m : `${provider.id}/${m}`;
          return m.toLowerCase().includes(q) || full.toLowerCase().includes(q);
        })
      : all;
    // Models that were turned off stay visible for management, but sink to
    // the bottom so the enabled catalog remains easy to scan.
    return sortModelsByEnabled(filtered, provider.id, modelStates);
  }, [provider, syncInfo, modelSearch, modelStates]);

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
    : sortedCredentials.length;
  const isSearchProvider =
    provider.category === "search" ||
    provider.category === "fetch" ||
    provider.providerType === "search" ||
    provider.providerType === "fetch";
  const isKeyless =
    typeof provider.requiresKey === "boolean"
      ? !provider.requiresKey
      : provider.id === "cloudflare-ai" || provider.id === "pollinations";
  const hasOAuth = Boolean(provider.hasOAuth || provider.authType === "oauth");
  const supportsApiKey =
    !isAntigravity &&
    provider.supportsApiKey !== false &&
    (!hasOAuth || Boolean(provider.authModes?.includes("apikey")));
  const isConnected = provider.requiresUrl
    ? Boolean(provider.baseUrl)
    : connectionCount > 0 || Boolean(provider.hasEnvKey) || isKeyless;
  const nextPriority =
    sortedCredentials.reduce((max, c) => Math.max(max, c.priority ?? 1), 0) + 1;

  // Enabled and "connected", but every connection is switched off: the provider
  // cannot serve anything. Shown as a banner so the dead state is obvious
  // without having to scroll through the connection list.
  const usableConnections = sortedCredentials.filter((c) => c.enabled !== false).length;
  const envUsable = Boolean(provider.hasEnvKey);
  const noUsableCredential =
    !isSearchProvider &&
    provider.enabled &&
    !isKeyless &&
    !envUsable &&
    (sortedCredentials.length > 0
      ? usableConnections === 0
      : !provider.isBuiltIn && (provider.allModels?.length ?? 0) > 0);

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
            <div className="relative shrink-0">
              <ProviderIcon providerId={provider.id} size={48} version={provider.iconUpdatedAt} />
              {!provider.isBuiltIn && (
                <button
                  type="button"
                  onClick={handleRefreshIcon}
                  disabled={refreshingIcon}
                  title={t("providers.refreshIcon")}
                  className="absolute -bottom-1 -right-1 inline-flex items-center justify-center w-5 h-5 rounded-full bg-surface-2 border border-border text-text-muted hover:text-primary transition-colors cursor-pointer disabled:opacity-60"
                >
                  <span
                    className={`material-symbols-outlined text-[13px] ${refreshingIcon ? "animate-spin" : ""}`}
                  >
                    {refreshingIcon ? "progress_activity" : "sync"}
                  </span>
                </button>
              )}
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-xl sm:text-2xl font-bold text-text-main break-words">
                  {provider.name}
                </h1>
                {provider.authType === "oauth" && (
                  <Badge variant="primary" size="sm">
                    OAuth
                  </Badge>
                )}
                {provider.category === "search" && (
                  <Badge variant="info" size="sm">
                    {t("providers.badgeSearch")}
                  </Badge>
                )}
                {provider.category === "fetch" && (
                  <Badge variant="info" size="sm">
                    {t("providers.badgeFetch")}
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

          {isConnected && (
            <div className="flex items-center gap-3 shrink-0">
              <Toggle
                checked={provider.enabled}
                label={provider.enabled ? t("common.enabled") : t("common.disabled")}
                onChange={handleToggleProvider}
              />
            </div>
          )}
        </div>
      </div>

      {noUsableCredential && (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3.5 py-3 text-amber-700 dark:text-amber-300"
        >
          <span className="material-symbols-outlined text-[20px] shrink-0">warning</span>
          <div className="min-w-0">
            <p className="text-sm font-semibold">{t("providers.noUsableCredentialBanner")}</p>
            <p className="text-xs mt-0.5 opacity-90">{t("providers.noUsableCredentialHint")}</p>
          </div>
        </div>
      )}

      {/* Connections Card */}
      <Card
        title={t("providers.connections")}
        icon={hasOAuth ? "verified_user" : "key"}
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
              {sortedAgyAccounts.length > 0 && (
                <Button size="sm" icon="add" onClick={() => setOauthModalOpen(true)}>
                  {t("common.add")}
                </Button>
              )}
            </div>
          ) : hasOAuth && sortedCredentials.length > 0 ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" icon="login" onClick={() => setOauthModalOpen(true)}>
                Connect OAuth
              </Button>
              {supportsApiKey && (
                <Button size="sm" variant="secondary" icon="add" onClick={() => setAddKeyModalOpen(true)}>
                  Add API Key
                </Button>
              )}
            </div>
          ) : !hasOAuth && (sortedCredentials.length > 0 || (supportsApiKey && isKeyless)) ? (
            <Button size="sm" icon="add" onClick={() => setAddKeyModalOpen(true)}>
              {t("common.add")}
            </Button>
          ) : undefined
        }
      >
        {isAntigravity ? (
          sortedAgyAccounts.length === 0 ? (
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
              {agyStatus?.maskedClientId && (
                <p className="text-xs text-text-muted">
                  OAuth Client: <code className="font-mono">{agyStatus.maskedClientId}</code>
                </p>
              )}
              <div className="divide-y divide-border-subtle border border-border-subtle rounded-xl">
                {sortedAgyAccounts.map((acc, pos) => {
                  const isEnabled = acc.enabled !== false;
                  const priority = acc.priority ?? pos + 1;
                  return (
                    <div
                      key={acc.id}
                      className={`flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-3.5 py-3 ${
                        isEnabled ? "" : "opacity-60"
                      }`}
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <div className="flex flex-col shrink-0">
                          <button
                            type="button"
                            disabled={pos === 0}
                            onClick={() => handleSwapPriority(sortedAgyAccounts, pos, pos - 1)}
                            className={`p-0.5 rounded ${
                              pos === 0
                                ? "text-text-muted/30 cursor-not-allowed"
                                : "text-text-muted hover:text-primary hover:bg-surface-2 cursor-pointer"
                            }`}
                            title="Move up"
                          >
                            <span className="material-symbols-outlined text-[16px]">
                              keyboard_arrow_up
                            </span>
                          </button>
                          <button
                            type="button"
                            disabled={pos === sortedAgyAccounts.length - 1}
                            onClick={() => handleSwapPriority(sortedAgyAccounts, pos, pos + 1)}
                            className={`p-0.5 rounded ${
                              pos === sortedAgyAccounts.length - 1
                                ? "text-text-muted/30 cursor-not-allowed"
                                : "text-text-muted hover:text-primary hover:bg-surface-2 cursor-pointer"
                            }`}
                            title="Move down"
                          >
                            <span className="material-symbols-outlined text-[16px]">
                              keyboard_arrow_down
                            </span>
                          </button>
                        </div>
                        <ProviderIcon providerId="antigravity" size={28} />
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-sm font-medium text-text-main truncate">
                              {acc.name || acc.email || `Account #${acc.index + 1}`}
                            </span>
                            <Badge variant={isEnabled ? "success" : "default"} size="sm" dot>
                              {isEnabled ? t("common.active") : t("common.disabled")}
                            </Badge>
                            <span className="text-xs font-mono text-text-muted">#{priority}</span>
                          </div>
                          <div className="text-xs font-mono text-text-muted truncate">
                            {acc.email ? `${acc.email} · ` : ""}
                            {acc.projectId} · {acc.maskedToken}
                          </div>
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0 self-end sm:self-center">
                        <Toggle
                          size="sm"
                          checked={isEnabled}
                          onChange={(val) =>
                            handleToggleCredential({ id: acc.id, index: acc.index }, val)
                          }
                        />
                        <button
                          type="button"
                          onClick={() =>
                            setEditingConnection({
                              id: acc.id,
                              index: acc.index,
                              name: acc.name || acc.email || `Account #${acc.index + 1}`,
                              priority,
                              email: acc.email,
                            })
                          }
                          className="p-1.5 rounded-lg text-text-muted hover:text-text-main hover:bg-surface-2 transition-colors cursor-pointer"
                          title={t("common.edit")}
                        >
                          <span className="material-symbols-outlined text-[18px]">edit</span>
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setDeleteConnectionTarget({
                              kind: "agy",
                              id: acc.id,
                              name: acc.name || acc.email || `Account #${acc.index + 1}`,
                            })
                          }
                          className="p-1.5 rounded-lg text-text-muted hover:text-red-500 hover:bg-red-500/10 transition-colors cursor-pointer"
                          title={t("common.remove")}
                        >
                          <span className="material-symbols-outlined text-[18px]">delete</span>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )
        ) : (
          <div className="flex flex-col gap-4">
            {isKeyless && sortedCredentials.length === 0 && (
              <div className="flex items-center gap-2.5 px-3.5 py-2.5 rounded-xl bg-primary/8 border border-primary/20 text-xs text-text-muted">
                <span className="material-symbols-outlined text-primary text-[16px]">info</span>
                <span>
                  {provider.requiresUrl
                    ? "No API key required. Set the service URL in the Endpoint section below."
                    : provider.id === "cloudflare-ai"
                      ? "Uses native Cloudflare Workers AI binding (env.AI) — no API key required."
                      : "Works keyless by default. You can optionally add API keys for higher rate limits."}
                </span>
              </div>
            )}

            {sortedCredentials.length > 0 ? (
              <div className="divide-y divide-border-subtle border border-border-subtle rounded-xl">
                {sortedCredentials.map((cred, pos) => (
                  <div
                    key={cred.id}
                    className={`flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-3.5 py-2.5 ${
                      cred.enabled ? "" : "opacity-60"
                    }`}
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <div className="flex flex-col shrink-0">
                        <button
                          type="button"
                          disabled={pos === 0}
                          onClick={() => handleSwapPriority(sortedCredentials, pos, pos - 1)}
                          className={`p-0.5 rounded ${
                            pos === 0
                              ? "text-text-muted/30 cursor-not-allowed"
                              : "text-text-muted hover:text-primary hover:bg-surface-2 cursor-pointer"
                          }`}
                          title="Move up"
                        >
                          <span className="material-symbols-outlined text-[16px]">
                            keyboard_arrow_up
                          </span>
                        </button>
                        <button
                          type="button"
                          disabled={pos === sortedCredentials.length - 1}
                          onClick={() => handleSwapPriority(sortedCredentials, pos, pos + 1)}
                          className={`p-0.5 rounded ${
                            pos === sortedCredentials.length - 1
                              ? "text-text-muted/30 cursor-not-allowed"
                              : "text-text-muted hover:text-primary hover:bg-surface-2 cursor-pointer"
                          }`}
                          title="Move down"
                        >
                          <span className="material-symbols-outlined text-[16px]">
                            keyboard_arrow_down
                          </span>
                        </button>
                      </div>
                      <span className="material-symbols-outlined text-[18px] text-text-muted shrink-0">
                        key
                      </span>
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-sm font-medium text-text-main truncate">
                            {cred.name}
                          </span>
                          <Badge variant={cred.enabled ? "success" : "default"} size="sm" dot>
                            {cred.enabled ? t("common.active") : t("common.disabled")}
                          </Badge>
                          <span className="text-xs font-mono text-text-muted">
                            #{cred.priority}
                          </span>
                        </div>
                        {!cred.enabled && (
                          <p className="text-xs text-amber-600 dark:text-amber-400 mt-0.5">
                            {cred.disabledReason
                              ? t("providers.credentialDisableReason", {
                                  when: cred.disabledAt
                                    ? new Date(cred.disabledAt).toLocaleString()
                                    : "—",
                                  reason: cred.disabledReason,
                                })
                              : t("providers.credentialDisabledHint")}
                          </p>
                        )}
                        <code className="text-xs font-mono text-text-muted">
                          {cred.email ? `${cred.email} · ` : ""}
                          {cred.maskedKey}
                        </code>
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0 self-end sm:self-center">
                      <Toggle
                        size="sm"
                        checked={cred.enabled}
                        onChange={(val) =>
                          handleToggleCredential({ id: cred.id, index: cred.index }, val)
                        }
                      />
                      <button
                        type="button"
                        onClick={() =>
                          setEditingConnection({
                            id: cred.id,
                            index: cred.index,
                            name: cred.name,
                            priority: cred.priority,
                          })
                        }
                        className="p-1.5 rounded-lg text-text-muted hover:text-text-main hover:bg-surface-2 transition-colors cursor-pointer"
                        title={t("common.edit")}
                      >
                        <span className="material-symbols-outlined text-[18px]">edit</span>
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          setDeleteConnectionTarget({
                            kind: "key",
                            index: cred.index,
                            name: cred.name,
                          })
                        }
                        className="p-1.5 rounded-lg text-text-muted hover:text-red-500 hover:bg-red-500/10 transition-colors cursor-pointer"
                        title={t("common.remove")}
                      >
                        <span className="material-symbols-outlined text-[18px]">delete</span>
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              !isKeyless && (
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 py-3 px-4 rounded-xl border border-dashed border-border">
                  <div className="flex items-center gap-3">
                    <div className="inline-flex items-center justify-center w-9 h-9 rounded-full bg-primary/10 text-primary shrink-0">
                      <span className="material-symbols-outlined text-[18px]">
                        {hasOAuth ? "lock" : "key"}
                      </span>
                    </div>
                    <p className="text-sm text-text-muted">{t("providers.noKeysStored")}</p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {hasOAuth && (
                      <Button size="sm" icon="login" onClick={() => setOauthModalOpen(true)}>
                        Connect OAuth
                      </Button>
                    )}
                    {supportsApiKey && (
                      <Button
                        size="sm"
                        variant={hasOAuth ? "secondary" : "primary"}
                        icon="add"
                        onClick={() => setAddKeyModalOpen(true)}
                      >
                        {hasOAuth ? "Add API Key" : t("common.add")}
                      </Button>
                    )}
                  </div>
                </div>
              )
            )}
          </div>
        )}
      </Card>

      {/* Endpoint Card — search/fetch providers use fixed upstreams, except
          self-hosted SearXNG and Jina Reader (optional custom base URL). */}
      {(!isSearchProvider || provider.id === "searxng" || provider.id === "jina-reader") && (
      <Card title={t("providers.endpoint")} icon="link">
        <div className="flex flex-col gap-4">
          <Input
            label={
              provider.id === "searxng"
                ? "SearXNG Instance URL"
                : provider.id === "jina-reader"
                  ? "Jina Reader Base URL"
                  : t("providers.customEndpointLabel")
            }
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
                variant="secondary"
                icon="delete"
                onClick={() => setConfirmDeleteProvider(true)}
              >
                {t("providers.deleteProvider")}
              </Button>
            )}
          </div>

          <div className="pt-4 border-t border-border-subtle flex flex-col gap-3">
            <h4 className="text-sm font-semibold text-text-main">{t("providers.keyStrategy.title")}</h4>
            <div className="grid gap-3 md:grid-cols-[1fr_auto] md:items-end">
              <label className="flex flex-col gap-1.5 text-sm font-medium text-text-main">
                {t("providers.keyStrategy.label")}
                <select
                  value={keyStrategy}
                  onChange={(event) => setKeyStrategy(event.target.value as typeof keyStrategy)}
                  className="w-full py-2.5 px-3 text-sm bg-surface-2 border border-transparent rounded-[10px] text-text-main focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                >
                  <option value="priority">{t("providers.keyStrategy.priority")}</option>
                  <option value="round-robin">{t("providers.keyStrategy.roundRobin")}</option>
                  <option value="random">{t("providers.keyStrategy.random")}</option>
                  <option value="least-used">{t("providers.keyStrategy.leastUsed")}</option>
                </select>
              </label>
              <Button
                size="sm"
                loading={savingKeyStrategy}
                onClick={async () => {
                  setSavingKeyStrategy(true);
                  try {
                    await apiFetch(`/api/admin/providers/${encodeURIComponent(provider.id)}/key-strategy`, {
                      method: "POST",
                      body: JSON.stringify({ strategy: keyStrategy }),
                    });
                    notify("success", t("providers.keyStrategy.saved"));
                  } catch (err: any) {
                    notify("error", err.message || "Failed to save key strategy");
                  } finally {
                    setSavingKeyStrategy(false);
                  }
                }}
              >
                {t("common.save")}
              </Button>
            </div>
            <p className="text-xs text-text-muted">{t("providers.keyStrategy.hint")}</p>
          </div>

          <div className="pt-4 border-t border-border-subtle flex flex-col gap-3">
  <h4 className="text-sm font-semibold text-text-main">Proxy Pool Assignment</h4>
  <div className="grid gap-3 md:grid-cols-[1fr_1fr_auto] md:items-end">
  <label className="flex flex-col gap-1.5 text-sm font-medium text-text-main">
  Proxy pool
  <select value={proxyAssignment?.poolId || ""} onChange={(event) => setProxyAssignment((current) => ({ poolId: event.target.value, strategy: current?.strategy || "round-robin" }))} className="w-full py-2.5 px-3 text-sm bg-surface-2 border border-transparent rounded-[10px] text-text-main focus:outline-none focus:ring-2 focus:ring-brand-500/30">
  <option value="">None (direct)</option>
  {proxyPools.map((pool) => <option key={pool.id} value={pool.id}>{pool.name}{pool.enabled ? "" : " (disabled)"}</option>)}
  </select>
  </label>
  <label className="flex flex-col gap-1.5 text-sm font-medium text-text-main">
  Rotation strategy
  <select value={proxyAssignment?.strategy || "round-robin"} onChange={(event) => setProxyAssignment((current) => ({ poolId: current?.poolId || "", strategy: event.target.value as "none" | "round-robin" | "random" }))} className="w-full py-2.5 px-3 text-sm bg-surface-2 border border-transparent rounded-[10px] text-text-main focus:outline-none focus:ring-2 focus:ring-brand-500/30">
  <option value="round-robin">Round-robin</option>
  <option value="random">Random</option>
  <option value="none">First enabled proxy only</option>
  </select>
  </label>
  <Button size="sm" loading={savingProxyAssignment} onClick={async () => {
    setSavingProxyAssignment(true);
    try {
      const result = await apiFetch<{ assignment: { poolId: string; strategy: "none" | "round-robin" | "random" } | null }>(`/api/admin/providers/${encodeURIComponent(provider.id)}/proxy-assignment`, { method: "POST", body: JSON.stringify({ poolId: proxyAssignment?.poolId || "", strategy: proxyAssignment?.strategy || "round-robin" }) });
      setProxyAssignment(result.assignment);
      notify("success", result.assignment ? "Proxy pool assigned to provider" : "Provider uses direct egress");
    } catch (err: any) {
      notify("error", err.message || "Failed to save proxy assignment");
    } finally {
      setSavingProxyAssignment(false);
    }
  }}>Save</Button>
  </div>
  <p className="text-xs text-text-muted">Connections can inherit this assignment, select their own pool, or force direct egress.</p>
  </div>

  {provider.supportsProxy !== false && (
            <div className="pt-4 border-t border-border-subtle flex flex-col gap-3">
              <Input
                label={t("providers.proxyLabel")}
                placeholder={t("providers.proxyPlaceholder")}
                hint={t("providers.proxyHint")}
                value={proxyUrl}
                onChange={(e) => setProxyUrl(e.target.value)}
              />
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" onClick={handleSaveProxy} loading={savingProxy}>
                  {t("common.save")}
                </Button>
                {provider.hasProxy && (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={handleResetProxy}
                    loading={savingProxy}
                  >
                    {t("providers.resetProxy")}
                  </Button>
                )}
                {provider.hasProxy && (
                  <Badge variant="success" size="sm">
                    Proxy active
                  </Badge>
                )}
              </div>
            </div>
          )}
        </div>
      </Card>
      )}

      {/* Available Models Card — search/fetch providers have no models. */}
      {!isSearchProvider && (
      <Card
        title={
          isConnected
            ? `${t("providers.availableModels")} (${displayedModels.length})`
            : t("providers.availableModels")
        }
        icon="smart_toy"
        action={
          isConnected ? (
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
                variant="secondary"
                icon="science"
                onClick={() => handleTestModels()}
                loading={testing}
              >
                {t("providers.testModels")}
              </Button>
              {(provider.allModels || provider.models || []).length > 0 && (
                <>
                  <Button
                    size="sm"
                    variant="secondary"
                    icon="restart_alt"
                    onClick={() => handleBatchToggleModels(true)}
                    disabled={batchToggling}
                  >
                    {t("providers.enableAll")}
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    icon="block"
                    onClick={() => handleBatchToggleModels(false)}
                    disabled={batchToggling}
                  >
                    {t("providers.disableAll")}
                  </Button>
                </>
              )}
            </div>
          ) : undefined
        }
      >
        {!isConnected ? (
          <div className="py-6 text-center text-xs text-text-muted border border-dashed border-border rounded-xl">
            {t("providers.connectToViewModels")}
          </div>
        ) : (
        <div className="flex flex-col gap-4">
          {syncInfo && (
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={syncInfo.source === "upstream" ? "success" : "default"} size="sm">
                {syncInfo.source} · {displayedModels.length}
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
                variant="secondary"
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
                const isRowTesting = testingModelId === m;
                const fullModelId = m.startsWith(`${provider.id}/`) ? m : `${provider.id}/${m}`;

                return (
                  <div
                    key={m}
                    className={`px-3.5 py-2.5 flex items-center justify-between gap-3 ${
                      isKnown && !isEnabled ? "opacity-60" : ""
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <code className="text-xs sm:text-sm font-mono text-text-main break-all sm:truncate">
                          {fullModelId}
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

                    <div className="flex items-center gap-1.5 shrink-0">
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
                      <button
                        type="button"
                        onClick={() => handleTestModels([m])}
                        disabled={testing || isRowTesting}
                        className="p-1.5 rounded-lg text-text-muted hover:text-primary hover:bg-surface-2 transition-colors cursor-pointer disabled:opacity-50"
                        title="Test model"
                      >
                        <span
                          className={`material-symbols-outlined text-[16px] ${
                            isRowTesting ? "animate-spin" : ""
                          }`}
                        >
                          {isRowTesting ? "progress_activity" : "science"}
                        </span>
                      </button>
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
        )}
      </Card>
      )}

      {/* Add API Key Modal */}
      {supportsApiKey && (
        <AddApiKeyModal
          isOpen={addKeyModalOpen}
          providerId={provider.id}
          providerName={provider.name}
          defaultPriority={nextPriority}
          existingNames={sortedCredentials.map((c) => c.name)}
          onSaved={loadAll}
          onClose={() => setAddKeyModalOpen(false)}
        />
      )}

      {/* Edit Connection Modal */}
      <EditConnectionModal
        isOpen={Boolean(editingConnection)}
        providerId={provider.id}
        isOAuth={isAntigravity || (hasOAuth && !supportsApiKey)}
        maxPriority={isAntigravity ? sortedAgyAccounts.length : sortedCredentials.length}
        connection={editingConnection}
        onSaved={loadAll}
        onClose={() => setEditingConnection(null)}
      />

      {/* Delete Connection Confirm */}
      <ConfirmModal
        isOpen={Boolean(deleteConnectionTarget)}
        onClose={() => setDeleteConnectionTarget(null)}
        onConfirm={handleConfirmDeleteConnection}
        title={t("providers.deleteConnectionTitle")}
        message={t("providers.deleteConnectionMsg", {
          name: deleteConnectionTarget?.name || "",
        })}
        confirmText={t("common.confirm")}
        cancelText={t("common.cancel")}
        loading={deletingConnection}
      />

      {/* OAuth Modal */}
      {hasOAuth && (
        <OAuthModal
          isOpen={oauthModalOpen}
          onClose={() => setOauthModalOpen(false)}
          onSuccess={loadAll}
          providerId={provider.id}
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
