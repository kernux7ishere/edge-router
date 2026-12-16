import { useCallback, useEffect, useMemo, useState } from "react";
import {
  apiFetch,
  loadStoredModelTests,
  saveStoredModelTest,
  apiFetchNdjson,
  type AdminConfigResponse,
  type AntigravityAccount,
  type AntigravityStatusResponse,
  type ModelTestResult,
  type ProviderCredentialItem,
  type ProviderEgressInfo,
  type ProviderItem,
  type ProxyPool,
  type SearchConfigResponse,
} from "@web/lib/api";
import { useI18n } from "@web/i18n";
import { useToast } from "@web/lib/toast";
import { sortModelsByEnabled } from "@web/lib/availableModels";
import { enabledCredentials } from "@web/lib/credentialHealth";
import Card from "@web/components/ui/Card";
import Button from "@web/components/ui/Button";
import Input from "@web/components/ui/Input";
import Badge from "@web/components/ui/Badge";
import Toggle from "@web/components/ui/Toggle";
import Modal, { ConfirmModal } from "@web/components/ui/Modal";
import ProviderIcon from "@web/components/ui/ProviderIcon";
import ErrorDetail from "@web/components/ui/ErrorDetail";
import OAuthModal from "@web/components/providers/OAuthModal";
import AddApiKeyModal from "@web/components/providers/AddApiKeyModal";
import EditConnectionModal, { type EditableConnection } from "@web/components/providers/EditConnectionModal";
import { CAP_BITS, KIND_BITS, SRC_UNCLASSIFIED, canonLookupKey, capsList, ctxLabel, decodeMeta, metaKindLabel } from "@web/lib/modelMeta";
import { formatModelTestError } from "@web/lib/modelTestError";
import { disableCandidates, isTestableMeta, setCapBit, testableModels, unknownCaps } from "@web/lib/modelTesting";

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
  /** P2-2: `/antigravity/status` failed; accounts show as "unknown", page works. */
  const [agyStatusError, setAgyStatusError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  /** `/config` failed: the spinner must turn into an error with a retry. */
  const [loadError, setLoadError] = useState<string | null>(null);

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
  // `customBaseUrl` mirrors the stored override. `endpointDraft` is what the
  // input edits; the two differ only while the admin has an unsaved change.
  const [customBaseUrl, setCustomBaseUrl] = useState("");
  const [endpointDraft, setEndpointDraft] = useState("");
  const [endpointEditOpen, setEndpointEditOpen] = useState(false);
  const [endpointOverridden, setEndpointOverridden] = useState(false);
  const [keyStrategyDraft, setKeyStrategyDraft] = useState(keyStrategy);
  const [proxyUrl, setProxyUrl] = useState("");
  const [savingEndpoint, setSavingEndpoint] = useState(false);
  const [savingProxy, setSavingProxy] = useState(false);
  // Egress (per-provider Durable Object routing)
  const [egressMode, setEgressMode] = useState<"direct" | "do">("direct");
  const [egressRegion, setEgressRegion] = useState("wnam");
  const [savingEgress, setSavingEgress] = useState(false);
  const [confirmDeleteProvider, setConfirmDeleteProvider] = useState(false);
  const [refreshingIcon, setRefreshingIcon] = useState(false);

  // Models state
  const [modelSearch, setModelSearch] = useState("");
  const [syncingRoutes, setSyncingRoutes] = useState<number | null>(null);
  const [refreshingDict, setRefreshingDict] = useState(false);
  const [overrideTarget, setOverrideTarget] = useState<{
    modelId: string;
    kind: number;
    caps: number;
    ctx: string;
  } | null>(null);
  const [savingOverride, setSavingOverride] = useState(false);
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
  const [testProgress, setTestProgress] = useState<{ tested: number; total: number; skippedFresh: number } | null>(null);
  const [notTestedModels, setNotTestedModels] = useState<Set<string>>(new Set());
  // Seeded from localStorage: a test result survives a reload, with its age.
  const [testResults, setTestResults] = useState<Record<string, ModelTestResult>>(() => loadStoredModelTests());
  const [disableFailedOpen, setDisableFailedOpen] = useState(false);
  const [disablingFailed, setDisablingFailed] = useState(false);
  const [searchConfig, setSearchConfig] = useState<SearchConfigResponse | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchTesting, setSearchTesting] = useState(false);
  const [searchResult, setSearchResult] = useState<{
    engine: string;
    took_ms?: number;
    results: Array<{ title: string; url: string; content: string }>;
  } | null>(null);
  const [fetchUrl, setFetchUrl] = useState("");
  const [fetchTesting, setFetchTesting] = useState(false);
  const [fetchResult, setFetchResult] = useState<{
    provider: string;
    took_ms?: number;
    title: string;
    url: string;
    content: string;
  } | null>(null);
  const [copiedModel, setCopiedModel] = useState("");
  const [batchToggling, setBatchToggling] = useState(false);

  const isAntigravity = providerId === "antigravity";

  // The example request is generated for the provider shown on this page, so
  // the request must be re-fetched whenever the page's provider changes.
  const loadSearchConfig = useCallback(async () => {
    try {
      setSearchConfig(
        await apiFetch<SearchConfigResponse>(
          `/api/admin/search/config?provider=${encodeURIComponent(providerId)}`
        )
      );
    } catch {
      setSearchConfig(null);
    }
  }, [providerId]);

  const loadAll = useCallback(async () => {
    setLoadError(null);
    // P2-2: the Antigravity status is auxiliary. Fetching it in the same
    // `Promise.all` as `/config` let one failing status call take down the whole
    // page. It now fails on its own and the accounts section says "unknown".
    setAgyStatusError(null);
    const agyPromise: Promise<AntigravityStatusResponse | null> = isAntigravity
      ? apiFetch<AntigravityStatusResponse>("/api/admin/antigravity/status")
          .then((res) => {
            setAgyStatus(res);
            return res;
          })
          .catch((err: unknown) => {
            setAgyStatus(null);
            setAgyStatusError((err as { message?: string })?.message || "Failed to load accounts");
            return null;
          })
      : Promise.resolve(null);
    try {
      const [cfgOutcome] = await Promise.all([apiFetch<AdminConfigResponse>("/api/admin/config"), agyPromise]);
      const cfg = cfgOutcome;
      setConfig(cfg);
      setProxyPools(cfg.proxyPools || []);
      setProxyAssignment(cfg.proxyAssignments?.[providerId] || null);
      const provForKey = cfg.providers.find((p) => p.id === providerId);
      setKeyStrategy((provForKey?.keyStrategy as any) || "priority");
      onConfigLoaded?.(cfg);
      const isSearchLike = cfg.providers.find((p) => p.id === providerId)?.providerType;
      if (isSearchLike === "search" || isSearchLike === "fetch") {
        void loadSearchConfig();
      }
      const found = cfg.providers.find((p) => p.id === providerId);
      if (found) {
        // A stored override only exists when the config flags it; otherwise the
        // provider's baseUrl is the default. Keep the two apart so the Config
        // card can show which URL is actually in effect.
        const storedOverride = found.hasCustomEndpoint ? found.baseUrl || "" : "";
        setCustomBaseUrl(storedOverride);
        setEndpointDraft(storedOverride);
        setProxyUrl(found.proxyUrl || "");
        setKeyStrategyDraft(found.keyStrategy || "priority");
      }
    } catch (err: any) {
      // Keep the page in an explicit error state: a spinner forever hides the
      // real problem (network, worker error, stale bundle) from the user.
      setLoadError(err?.message || "Failed to load provider details");
    } finally {
      setLoading(false);
    }
  }, [providerId, isAntigravity, notify, onConfigLoaded, loadSearchConfig]);

  useEffect(() => {
    setLoading(true);
    setSyncInfo(null);
    setTestResults(loadStoredModelTests());
    setModelSearch("");
    setNewModel("");
    setAddKeyModalOpen(false);
    setEditingConnection(null);
    setEndpointEditOpen(false);
    setEndpointOverridden(false);
    setAgyStatus(null);
    setAgyStatusError(null);
    loadAll();
  }, [providerId, loadAll]);

  const provider: ProviderItem | null = useMemo(
    () => config?.providers.find((p) => p.id === providerId) || null,
    [config, providerId]
  );

  // Seed the Egress picker from the provider entry (defaults when unset).
  useEffect(() => {
    if (!provider?.egress) return;
    setEgressMode(provider.egress.mode ?? provider.egress.effective.mode);
    setEgressRegion(provider.egress.region ?? provider.egress.effective.region);
  }, [provider?.id, provider?.egress]);

  const modelStates = config?.modelStates || {};

  // Declared before every handler/memo that reads them (`handleTestModels`,
  // `failedModelsForDisable`): a `useMemo` factory runs during render, so a
  // later `const` here is a TDZ crash that unmounts the whole dashboard.
  const modelMeta = config?.modelMeta || {};
  /**
   * Test Models exercises chat completions and moderation guards; any other
   * kind (embedding/image/decision/rerank) is shown as "not tested" instead of
   * a fake failure.
   */
  const supportsKind = (_p: ProviderItem, kind: number) =>
    kind === KIND_BITS.chat || kind === KIND_BITS.moderation;
  const metaFor = (providerIdForKey: string, modelId: string) =>
    decodeMeta(modelMeta[canonLookupKey(providerIdForKey, modelId)]);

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
        body: JSON.stringify({ baseUrl: endpointDraft.trim() }),
      });
      setCustomBaseUrl(endpointDraft.trim());
      setEndpointEditOpen(false);
      setEndpointOverridden(false);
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
      setEndpointDraft(res.baseUrl || "");
      setEndpointEditOpen(false);
      setEndpointOverridden(false);
      notify("success", "Endpoint reset to default");
      await loadAll();
    } catch (err: any) {
      notify("error", err.message || "Failed to reset endpoint");
    } finally {
      setSavingEndpoint(false);
    }
  };

  const handleSaveEgress = async () => {
    if (!provider) return;
    setSavingEgress(true);
    try {
      const result = await apiFetch<{ egress: ProviderEgressInfo }>(
        `/api/admin/providers/${encodeURIComponent(provider.id)}/egress`,
        {
          method: "POST",
          body: JSON.stringify({ mode: egressMode, region: egressMode === "do" ? egressRegion : undefined }),
        },
      );
      setConfig((current) =>
        current
          ? {
              ...current,
              providers: current.providers.map((p) =>
                p.id === provider.id ? { ...p, egress: result.egress } : p,
              ),
            }
          : current,
      );
      notify("success", t("providers.egress.saved"));
    } catch (err: any) {
      notify("error", err.message || t("providers.egress.saved"));
    } finally {
      setSavingEgress(false);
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

  const MODEL_TEST_FRESH_TTL_MS = 6 * 60 * 60 * 1000;

  const handleTestModels = async (requested?: string[]) => {
    if (!provider) return;
    // Test Models exercises chat + moderation rows (and unclassified rows):
    // never send embedding/decision/image rows.
    const explicitModels = requested
      ? testableModels(requested, provider.id, metaFor)
      : undefined;
    if (requested?.length && explicitModels && explicitModels.length === 0) {
      notify("info", t("providers.kindNotTested"));
      return;
    }

    // For "Test all", filter to testable enabled models and skip those that
    // already passed within the 6h TTL (unless every model is fresh, in which
    // case re-test all so clicking the button always runs).
    let initialModels: string[] | undefined = explicitModels;
    let skippedFresh = 0;
    if (!requested) {
      const enabledModels = (provider.allModels || provider.models || []).filter(
        (m) => modelStates[`${provider.id}/${m}`]?.enabled !== false,
      );
      const testableAll = testableModels(enabledModels, provider.id, metaFor);
      if (testableAll.length > 0) {
        const now = Date.now();
        const stale = testableAll.filter((m) => {
          const prev = testResults[m];
          return !(prev?.success && prev.testedAt && now - prev.testedAt < MODEL_TEST_FRESH_TTL_MS);
        });
        if (stale.length > 0 && stale.length < testableAll.length) {
          skippedFresh = testableAll.length - stale.length;
          initialModels = stale;
        } else {
          initialModels = testableAll;
        }
      }
    }

    const singleModel = initialModels?.length === 1 ? initialModels[0] : null;
    if (singleModel) setTestingModelId(singleModel);
    else setTesting(true);

    let okCount = 0;
    let tested = 0;
    let expected = initialModels?.length ?? 0;
    let notTestedCount = 0;
    if (!singleModel) {
      setTestProgress(expected > 0 ? { tested: 0, total: expected, skippedFresh } : null);
      setNotTestedModels(new Set());
    } else {
      setNotTestedModels((prev) => {
        if (!prev.has(singleModel)) return prev;
        const next = new Set(prev);
        next.delete(singleModel);
        return next;
      });
    }

    try {
      // A Worker invocation allows ~50 subrequests: the endpoint tests ≤40
      // models per call and returns the rest as `skipped`. Walk the queue
      // sequentially, show live "Tested X / N" progress, retry a failed batch
      // once, and mark any still-unreached models as "not tested".
      const endpoint = `/api/admin/providers/${encodeURIComponent(provider.id)}/test-models`;
      type Item = {
        type: string;
        total?: number;
        skipped?: number | string[];
        rateLimited?: boolean;
        retryAfter?: number;
        result?: ModelTestResult;
      };

      const pending: string[] = initialModels ? [...initialModels] : [];
      const seenResult = new Set<string>();

      const runBatch = async (batchModels?: string[]): Promise<{ rateLimited: boolean; retryAfter: number }> => {
        const received = new Set<string>();
        let batchRateLimited = false;
        let batchRetryAfter = 0;

        const onItem = (item: Item) => {
          if (item.type === "start") {
            const skippedCount =
              typeof item.skipped === "number"
                ? item.skipped
                : Array.isArray(item.skipped)
                  ? item.skipped.length
                  : 0;
            if (!batchModels) {
              expected = Math.max(expected, (item.total ?? 0) + skippedCount);
            }
            if (!singleModel && expected > 0) {
              setTestProgress({ tested, total: expected, skippedFresh });
            }
          }
          if (item.type === "done") {
            if (Array.isArray(item.skipped) && item.skipped.length > 0) {
              const queued = new Set(pending);
              for (const m of item.skipped) {
                if (!seenResult.has(m) && !queued.has(m)) {
                  pending.push(m);
                  queued.add(m);
                }
              }
            }
            if (item.rateLimited) {
              batchRateLimited = true;
              batchRetryAfter = Math.max(batchRetryAfter, item.retryAfter ?? 3);
            }
          }
          if (item.type === "result" && item.result) {
            const result = item.result;
            received.add(result.model);
            if (!seenResult.has(result.model)) {
              seenResult.add(result.model);
              tested += 1;
              if (result.success) okCount += 1;
            }
            saveStoredModelTest(result);
            setTestResults((prev) => ({ ...prev, [result.model]: result }));
            setNotTestedModels((prev) => {
              if (!prev.has(result.model)) return prev;
              const next = new Set(prev);
              next.delete(result.model);
              return next;
            });
            if (!singleModel && expected > 0) {
              setTestProgress({ tested, total: expected, skippedFresh });
            }
          }
        };

        const body = batchModels ? { models: batchModels } : {};
        try {
          await apiFetchNdjson<Item>(endpoint, { method: "POST", body: JSON.stringify(body) }, onItem);
        } catch (err) {
          // Retry the remaining untested models of this batch once before
          // marking them "not tested" (distinct from a real model failure).
          const remaining = batchModels ? batchModels.filter((m) => !received.has(m)) : undefined;
          if (!remaining || remaining.length === 0) throw err;
          try {
            await apiFetchNdjson<Item>(
              endpoint,
              { method: "POST", body: JSON.stringify({ models: remaining }) },
              onItem,
            );
          } catch {
            const stillUntested = remaining.filter((m) => !received.has(m));
            if (stillUntested.length > 0) {
              notTestedCount += stillUntested.length;
              setNotTestedModels((prev) => {
                const next = new Set(prev);
                for (const m of stillUntested) next.add(m);
                return next;
              });
            }
          }
        }
        return { rateLimited: batchRateLimited, retryAfter: batchRetryAfter };
      };

      if (!initialModels) {
        const first = await runBatch(undefined);
        if (first.rateLimited && pending.length > 0) {
          await new Promise((r) => setTimeout(r, Math.min(Math.max(first.retryAfter, 1), 15) * 1000));
        }
      }

      while (pending.length > 0) {
        const batch = pending.splice(0, 40);
        const batchOutcome = await runBatch(batch);
        if (batchOutcome.rateLimited && pending.length > 0) {
          await new Promise((r) => setTimeout(r, Math.min(Math.max(batchOutcome.retryAfter, 1), 15) * 1000));
        }
      }

      const testedLabel = expected > tested ? `${tested} of ${expected}` : String(tested);
      const extras: string[] = [];
      if (skippedFresh > 0) extras.push(`${skippedFresh} cached OK`);
      if (notTestedCount > 0) extras.push(`${notTestedCount} not tested`);
      const suffix = extras.length > 0 ? ` (${extras.join(", ")})` : "";
      const summary = `Tested ${testedLabel} model(s): ${okCount} passed${suffix}`;
      // P2-1: a run where nothing passed is not a success. All failed → error,
      // some failed → warning, everything passed → success.
      if (tested > 0 && okCount === 0) notify("error", summary);
      else if (okCount < tested) notify("warning", summary);
      else if (notTestedCount > 0) notify("warning", summary);
      else notify("success", summary);
    } catch (err: any) {
      notify("error", err.message || "Model test failed");
    } finally {
      setTesting(false);
      setTestingModelId(null);
      setTestProgress(null);
    }
  };

  /**
   * Models whose last test failed for a reason retrying will not fix. Transient
   * failures (timeouts, 429/quota, 5xx) are excluded: they can pass later.
   */
  const failedModelsForDisable = useMemo(() => {
    const qualifying: ModelTestResult[] = [];
    const transient: ModelTestResult[] = [];
    /** Failures the dialog cannot act on (non-chat rows): listed, never hidden. */
    const other: ModelTestResult[] = [];
    // A chat probe failing says nothing about a valid embedding/decision row:
    // only chat (or unclassified) rows may be disabled from a failed test.
    const disabledable = new Set(
      provider ? disableCandidates(Object.values(testResults), provider.id, metaFor).map((r) => r.model) : [],
    );
    for (const result of Object.values(testResults)) {
      if (result.success) continue;
      // A non-chat row was never a disable candidate; surface it rather than drop it.
      if (!disabledable.has(result.model)) {
        other.push(result);
        continue;
      }
      const isTransient =
        result.classification === "timeout" ||
        result.classification === "quota_exceeded" ||
        result.status === 429 ||
        result.status === 408 ||
        result.status >= 500;
      // P2-3: anything not proven transient (a 401/403/404 with an empty
      // classification, for example) used to be silently dropped; it now
      // qualifies. `other` only holds failures the dialog will not disable
      // (non-chat rows), so every failed model is accounted for. A fail-closed
      // `isTransient` check is the whole rule: unclassified ≠ transient.
      if (isTransient) transient.push(result);
      else qualifying.push(result);
    }
    return { qualifying, transient, other };
  }, [testResults, provider?.id, config?.modelMeta]);

  const handleDisableFailedModels = async () => {
    if (!provider) return;
    const { qualifying } = failedModelsForDisable;
    if (qualifying.length === 0) return;
    setDisablingFailed(true);
    try {
      // One batch call (backend compiles/removes per model): only the models it
      // reports as disabled have their failure badge cleared.
      const res = await apiFetch<{ ok: boolean; disabled?: string[]; error?: string }>(
        "/api/admin/models/toggle-batch",
        {
          method: "POST",
          body: JSON.stringify({
            provider: provider.id,
            models: qualifying.map((r) => r.model),
            enabled: false,
          }),
        },
      );
      if (!res || res.ok === false) throw new Error(res?.error || "Failed to disable models");
      const disabled = res.disabled ?? [];
      await loadAll();
      // Drop the stale failure badges for the rows that are now disabled.
      setTestResults((prev) => {
        const next = { ...prev };
        for (const model of disabled) delete next[model];
        return next;
      });
      setDisableFailedOpen(false);
      // P2-5: `disabled: []` (nothing actually disabled) is not a success.
      if (disabled.length === 0) {
        notify("info", "No models were disabled");
      } else if (disabled.length < qualifying.length) {
        notify(
          "warning",
          `Disabled ${disabled.length} of ${qualifying.length} model(s); the rest were left enabled`,
        );
      } else {
        notify("success", `Disabled ${disabled.length} model(s)`);
      }
    } catch (err: any) {
      notify("error", err.message || "Failed to disable models");
    } finally {
      setDisablingFailed(false);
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
    // Only send the rows whose state actually changes.
    const toChange = known.filter(
      (m) => (modelStates[`${provider.id}/${m}`]?.enabled !== false) !== enabled
    );
    if (toChange.length === 0) {
      notify("info", enabled ? "All models are already enabled" : "All models are already disabled");
      return;
    }
    setBatchToggling(true);
    try {
      // One request: the per-model loop sent hundreds of sequential POSTs (a
      // slow phone link timed out halfway) and could not report which models
      // failed.
      const res = await apiFetch<{ ok: boolean; disabled?: string[]; error?: string; failed?: string[] }>(
        "/api/admin/models/toggle-batch",
        {
          method: "POST",
          body: JSON.stringify({ provider: provider.id, models: toChange, enabled }),
        },
      );
      const changed = enabled ? toChange.filter((m) => !(res?.disabled ?? []).includes(m)) : (res?.disabled ?? []);
      const failed: string[] =
        res?.failed && res.failed.length > 0
          ? res.failed
          : changed.length < toChange.length
            ? toChange.filter((m) => !changed.includes(m))
            : [];
      if (res && res.ok === false) throw new Error(res.error || "Failed to update models");
      await loadAll();
      if (failed.length > 0) {
        const verb = enabled ? "enabled" : "disabled";
        notify(
          "warning",
          `${changed.length} of ${toChange.length} model(s) ${verb}; ${failed.length} failed: ${failed.slice(0, 5).join(", ")}${failed.length > 5 ? "…" : ""}`,
        );
      } else {
        notify("success", enabled ? "All models enabled" : "All models disabled");
      }
    } catch (err: any) {
      // The batch endpoint may have applied part of the change before failing;
      // re-read state so the switches reflect what the server actually holds.
      await Promise.resolve(loadAll()).catch(() => {});
      notify(
        "error",
        `${err?.message || "Failed to update models"} — some models may not have been updated; retry to finish.`,
      );
    } finally {
      setBatchToggling(false);
    }
  };

  const handleTestSearch = async () => {
    if (!provider || !searchQuery.trim()) return;
    setSearchTesting(true);
    try {
      const res = await apiFetch<{
        ok: boolean;
        engine: string;
        took_ms?: number;
        results: Array<{ title: string; url: string; content: string }>;
      }>("/api/admin/search/test", {
        method: "POST",
        body: JSON.stringify({ query: searchQuery.trim(), provider: provider.id }),
      });
      setSearchResult({ engine: res.engine, took_ms: res.took_ms, results: res.results || [] });
    } catch (err: any) {
      notify("error", err.message || "Search test failed");
    } finally {
      setSearchTesting(false);
    }
  };

  const handleClearSearchTest = () => {
    setSearchQuery("");
    setSearchResult(null);
  };

  const handleTestFetch = async () => {
    if (!provider || !fetchUrl.trim()) return;
    setFetchTesting(true);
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
        body: JSON.stringify({ url: fetchUrl.trim(), provider: provider.id }),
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
      setFetchTesting(false);
    }
  };

  const handleClearFetchTest = () => {
    setFetchUrl("");
    setFetchResult(null);
  };

  const handleSyncRoutes = async () => {
    if (!provider) return;
    setSyncingRoutes(0);
    try {
      let cursor: number | null = 0;
      let processed = 0;
      // A hard stop keeps a stuck cursor from looping forever (Free CPU budget).
      const limit = 200;
      let pages = 0;
      for (; pages < limit && cursor !== null; pages++) {
        // `processed` is the number of model rows compiled by the sync call.
        const page: {
          ok: boolean;
          processed: number;
          nextCursor: number | null;
          error?: string;
          routesWritten?: number;
          compiled?: number;
        } = await apiFetch("/api/admin/models/sync", {
          method: "POST",
          body: JSON.stringify({ provider: provider.id, cursor }),
        });
        if (page.ok === false) throw new Error(page.error || "Route sync failed");
        processed += page.processed || 0;
        setSyncingRoutes(processed);
        cursor = page.nextCursor ?? null;
      }
      if (cursor !== null) {
        // Stopped at the iteration guard with work left: not a success.
        notify(
          "warning",
          t("providers.syncRoutesPartial", {
            count: processed,
            remaining: Number.isFinite(cursor) ? String(cursor) : "?",
          }),
        );
      } else {
        notify("success", `Synced ${processed} model(s)`);
      }
      await loadAll();
    } catch (err: any) {
      notify("error", err.message || "Route sync failed");
    } finally {
      setSyncingRoutes(null);
    }
  };

  const handleForceRefreshDict = async () => {
    if (!provider) return;
    setRefreshingDict(true);
    try {
      const res = await apiFetch<{ ok: boolean; processed: number }>("/api/admin/models/reclassify", {
        method: "POST",
        body: JSON.stringify({ provider: provider.id, forceDict: true }),
      });
      notify("success", `Dictionary refreshed, reclassified ${res.processed} model(s)`);
      await loadAll();
    } catch (err: any) {
      notify("error", err.message || "Dictionary refresh failed");
    } finally {
      setRefreshingDict(false);
    }
  };

  const handleSaveOverride = async () => {
    if (!provider || !overrideTarget) return;
    setSavingOverride(true);
    try {
      await apiFetch("/api/admin/models/override", {
        method: "PUT",
        body: JSON.stringify({
          provider: provider.id,
          model: overrideTarget.modelId,
          kind: overrideTarget.kind,
          caps: overrideTarget.caps,
          ctx: overrideTarget.ctx.trim() ? Number(overrideTarget.ctx) : undefined,
        }),
      });
      notify("success", `Override saved for ${overrideTarget.modelId}`);
      setOverrideTarget(null);
      await loadAll();
    } catch (err: any) {
      notify("error", err.message || "Failed to save override");
    } finally {
      setSavingOverride(false);
    }
  };

  const handleResetOverride = async () => {
    if (!provider || !overrideTarget) return;
    setSavingOverride(true);
    try {
      await apiFetch("/api/admin/models/override", {
        method: "PUT",
        body: JSON.stringify({ provider: provider.id, model: overrideTarget.modelId, reset: true }),
      });
      notify("success", `Override reset for ${overrideTarget.modelId}`);
      setOverrideTarget(null);
      await loadAll();
    } catch (err: any) {
      notify("error", err.message || "Failed to reset override");
    } finally {
      setSavingOverride(false);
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
    return (
      <div className="flex flex-col items-center justify-center gap-3 py-16 text-sm text-text-muted">
        <span className="material-symbols-outlined text-[28px] animate-spin">progress_activity</span>
        {t("common.loading")}
      </div>
    );
  }

  if (loadError) {
    return (
      <Card>
        <div className="py-8 text-center space-y-3">
          <p className="text-sm text-red-500">{t("providers.loadFailed")}</p>
          <p className="text-xs text-text-muted break-words">{loadError}</p>
          <div className="flex justify-center gap-2">
            <Button size="sm" icon="refresh" onClick={() => { setLoading(true); void loadAll(); }}>
              {t("common.retry")}
            </Button>
            <Button size="sm" variant="ghost" icon="arrow_back" onClick={onBack}>
              {t("providers.backToProviders")}
            </Button>
          </div>
        </div>
      </Card>
    );
  }

  if (!provider) {
    return (
      <Card>
        <div className="py-8 text-center space-y-3">
          <p className="text-sm text-text-muted">{t("providers.notFound", { id: providerId })}</p>
          <Button size="sm" variant="secondary" icon="arrow_back" onClick={onBack}>
            {t("providers.backToProviders")}
          </Button>
        </div>
      </Card>
    );
  }

  // P2-2: when the account list could not be loaded, "0 connections" would be
  // a lie — the header says the count is unknown instead.
  const connectionCount = isAntigravity
    ? Math.max(provider.keyCount, agyStatus?.accountCount || 0)
    : sortedCredentials.length;
  const connectionCountUnknown = isAntigravity && Boolean(agyStatusError);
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

  // The Config card compares drafts against the stored values to decide when a
  // Save button is needed.
  const endpointSectionId = `provider-${provider.id}-endpoint-heading`;
  const storedProxyPoolId = proxyAssignment?.poolId || "";
  const storedProxyStrategy = proxyAssignment?.strategy || "round-robin";
  const storedProxyUrl = provider.proxyUrl || "";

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
                {connectionCountUnknown
                  ? t("providers.accountsUnknown")
                  : isKeyless && connectionCount === 0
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
          agyStatusError ? (
            // P2-2: the status call failed. The connections are unknown, not
            // empty; OAuth can still start (it does its own /start call).
            <div
              role="alert"
              className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 py-3 px-4 rounded-xl border border-amber-500/40 bg-amber-500/10"
            >
              <div className="flex items-start gap-3 min-w-0">
                <span className="material-symbols-outlined text-[18px] text-amber-500 shrink-0">help</span>
                <div className="min-w-0">
                  <p className="text-sm text-text-main font-medium">
                    {t("providers.accountsUnknownTitle")}
                  </p>
                  <p className="text-xs text-text-muted break-words">
                    {t("providers.accountsUnknownHint")} ({agyStatusError})
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <Button size="sm" variant="ghost" icon="refresh" onClick={() => void loadAll()}>
                  {t("common.retry")}
                </Button>
                <Button size="sm" icon="login" onClick={() => setOauthModalOpen(true)}>
                  {t("providers.connectGoogle")}
                </Button>
              </div>
            </div>
          ) : sortedAgyAccounts.length === 0 ? (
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
                      className={`flex flex-row items-center justify-between gap-2 sm:gap-3 px-3 sm:px-3.5 py-3 ${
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
                        <ProviderIcon providerId="antigravity" size={24} className="hidden sm:block" />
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
                      <div className="flex shrink-0 items-center gap-0.5 sm:gap-1.5 self-center">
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
                              // The status summary does not carry the pool yet;
                              // do not wipe an existing override with `""`.
                              proxyPoolId: (acc as { proxyPoolId?: string }).proxyPoolId,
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
                    className={`flex flex-row items-center justify-between gap-2 sm:gap-3 px-3 sm:px-3.5 py-2.5 ${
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
                      <div className="min-w-0 overflow-hidden">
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

                    <div className="flex shrink-0 items-center gap-0.5 sm:gap-1.5 self-center">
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
                            proxyPoolId: cred.proxyPoolId,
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

      {/* Config Card — search/fetch providers have no routing config here. */}
      {!isSearchProvider && (
      <Card title={t("providers.configTitle")} icon="tune">
        <div className="flex flex-col gap-4">
          {/* Endpoint — only editable for Custom Compatible providers */}
          {!provider.isBuiltIn && (
          <section aria-labelledby={endpointSectionId} className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 id={endpointSectionId} className="text-sm font-semibold text-text-main">
                {t("providers.endpoint")}
              </h4>
              <div className="flex flex-wrap items-center gap-2">
                {!endpointEditOpen && (
                  <Button
                    size="sm"
                    variant="secondary"
                    icon="edit"
                    onClick={() => {
                      setEndpointDraft(provider.baseUrl || "");
                      setEndpointOverridden(false);
                      setEndpointEditOpen(true);
                    }}
                  >
                    {t("providers.editEndpoint")}
                  </Button>
                )}
              </div>
            </div>
            {endpointEditOpen ? (
              <Input
                label={t("providers.endpointEffective")}
                placeholder="https://api.example.com/v1"
                value={endpointDraft}
                onChange={(e) => {
                  setEndpointDraft(e.target.value);
                  setEndpointOverridden(true);
                }}
                autoFocus
              />
            ) : (
              <p className="text-sm font-mono break-all text-text-main bg-surface-2/40 rounded-[10px] px-3 py-2.5">
                {provider.baseUrl || "—"}
              </p>
            )}
            {endpointEditOpen && (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  onClick={handleSaveEndpoint}
                  loading={savingEndpoint}
                  disabled={!endpointDraft.trim() || endpointDraft.trim() === (provider.baseUrl || "")}
                >
                  {t("common.save")}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setEndpointDraft(provider.baseUrl || "");
                    setEndpointOverridden(false);
                    setEndpointEditOpen(false);
                  }}
                >
                  {t("common.cancel")}
                </Button>
              </div>
            )}
          </section>
          )}

          {/* Key Rotation strategy */}
          <details className="pt-4 border-t border-border-subtle" data-config-section="key-strategy">
            <summary className="flex cursor-pointer select-none items-center justify-between gap-2 text-sm font-semibold text-text-main [&::-webkit-details-marker]:hidden">
              <span>{t("providers.keyStrategy.title")}</span>
              <span className="material-symbols-outlined text-[18px] text-text-muted" aria-hidden="true">
                expand_more
              </span>
            </summary>
            <div className="flex flex-col gap-3 pt-3">
              <div className="grid gap-3 md:grid-cols-[1fr_auto] md:items-end">
                <label className="flex flex-col gap-1.5 text-sm font-medium text-text-main">
                  {t("providers.keyStrategy.label")}
                  <select
                    value={keyStrategyDraft}
                    onChange={(event) => setKeyStrategyDraft(event.target.value as typeof keyStrategy)}
                    className="w-full py-2.5 px-3 text-sm bg-surface-2 border border-transparent rounded-[10px] text-text-main focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                  >
                    <option value="priority">{t("providers.keyStrategy.priority")}</option>
                    <option value="round-robin">{t("providers.keyStrategy.roundRobin")}</option>
                    <option value="random">{t("providers.keyStrategy.random")}</option>
                    <option value="least-used">{t("providers.keyStrategy.leastUsed")}</option>
                  </select>
                </label>
                {keyStrategyDraft !== keyStrategy && (
                  <Button
                    size="sm"
                    loading={savingKeyStrategy}
                    onClick={async () => {
                      setSavingKeyStrategy(true);
                      try {
                        await apiFetch(`/api/admin/providers/${encodeURIComponent(provider.id)}/key-strategy`, {
                          method: "POST",
                          body: JSON.stringify({ strategy: keyStrategyDraft }),
                        });
                        setKeyStrategy(keyStrategyDraft);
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
                )}
              </div>
              <p className="text-xs text-text-muted">{t("providers.keyStrategy.hint")}</p>
            </div>
          </details>

          {/* Proxy Pool Assignment */}
          <details className="pt-4 border-t border-border-subtle" data-config-section="proxy-pool">
            <summary className="flex cursor-pointer select-none items-center justify-between gap-2 text-sm font-semibold text-text-main [&::-webkit-details-marker]:hidden">
              <span>Proxy Pool Assignment</span>
              <span className="material-symbols-outlined text-[18px] text-text-muted" aria-hidden="true">
                expand_more
              </span>
            </summary>
            <div className="flex flex-col gap-3 pt-3">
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
                {(proxyAssignment?.poolId || "") !== storedProxyPoolId ||
                  (proxyAssignment?.strategy || "round-robin") !== storedProxyStrategy ? (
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
                  }}>{t("common.save")}</Button>
                ) : null}
              </div>
              <p className="text-xs text-text-muted">Connections can inherit this assignment, select their own pool, or force direct egress.</p>
            </div>
          </details>

          {/* Egress (per-provider Durable Object routing) */}
          <details className="pt-4 border-t border-border-subtle" data-config-section="egress-do">
            <summary className="flex cursor-pointer select-none items-center justify-between gap-2 text-sm font-semibold text-text-main [&::-webkit-details-marker]:hidden">
              <span>{t("providers.egress.title")}</span>
              <span className="material-symbols-outlined text-[18px] text-text-muted" aria-hidden="true">
                expand_more
              </span>
            </summary>
            <div className="flex flex-col gap-3 pt-3">
              <label className="flex flex-col gap-1.5 text-sm text-text-main">
                <span className="font-medium">{t("providers.egress.mode")}</span>
                <select
                  value={egressMode}
                  onChange={(event) => setEgressMode(event.target.value as "direct" | "do")}
                  className="w-full py-2.5 px-3 text-sm bg-surface-2 border border-transparent rounded-[10px] text-text-main focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                  data-egress-mode
                >
                  <option value="direct">{t("providers.egress.direct")}</option>
                  <option value="do">{t("providers.egress.do")}</option>
                </select>
              </label>
              {egressMode === "do" && (
                <label className="flex flex-col gap-1.5 text-sm text-text-main">
                  <span className="font-medium">{t("providers.egress.region")}</span>
                  <select
                    value={egressRegion}
                    onChange={(event) => setEgressRegion(event.target.value)}
                    className="w-full py-2.5 px-3 text-sm bg-surface-2 border border-transparent rounded-[10px] text-text-main focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                    data-egress-region
                  >
                    {(provider.egress?.regions || [egressRegion]).map((region) => (
                      <option key={region} value={region}>
                        {region}
                      </option>
                    ))}
                  </select>
                  <span className="text-xs text-text-muted">{t("providers.egress.regionHint")}</span>
                </label>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  loading={savingEgress}
                  onClick={handleSaveEgress}
                  disabled={
                    provider.egress
                      ? egressMode === (provider.egress.mode ?? provider.egress.effective.mode) &&
                        (egressMode !== "do" ||
                          egressRegion === (provider.egress.region ?? provider.egress.effective.region))
                      : false
                  }
                >
                  {t("common.save")}
                </Button>
                {provider.egress && (
                  <Badge variant="default" size="sm">
                    {t("providers.egress.current", {
                      value:
                        provider.egress.effective.mode === "do"
                          ? `do-${provider.egress.effective.region}`
                          : "direct",
                    })}
                  </Badge>
                )}
              </div>
              <p className="text-xs text-text-muted">{t("providers.egress.hint")}</p>
            </div>
          </details>

          {/* Egress Relay URL (advanced) */}
          {provider.supportsProxy !== false && (
            <details className="pt-4 border-t border-border-subtle" data-config-section="egress-relay">
              <summary className="flex cursor-pointer select-none items-center justify-between gap-2 text-sm font-semibold text-text-main [&::-webkit-details-marker]:hidden">
                <span>{t("providers.proxyLabel")}</span>
                <span className="material-symbols-outlined text-[18px] text-text-muted" aria-hidden="true">
                  expand_more
                </span>
              </summary>
              <div className="flex flex-col gap-3 pt-3">
                <Input
                  label={t("providers.proxyLabel")}
                  placeholder={t("providers.proxyPlaceholder")}
                  hint={t("providers.proxyHint")}
                  value={proxyUrl}
                  onChange={(e) => setProxyUrl(e.target.value)}
                />
                {(proxyUrl.trim() !== storedProxyUrl || savingProxy) && (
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
                  </div>
                )}
                {provider.hasProxy && (
                  <div>
                    <Badge variant="success" size="sm">
                      Proxy active
                    </Badge>
                  </div>
                )}
              </div>
            </details>
          )}

          {!provider.isBuiltIn && (
            <div className="pt-4 border-t border-border-subtle flex justify-end">
              <Button
                size="sm"
                variant="secondary"
                icon="delete"
                onClick={() => setConfirmDeleteProvider(true)}
              >
                {t("providers.deleteProvider")}
              </Button>
            </div>
          )}
        </div>
      </Card>
      )}

      {/* Example Request & Playground (search & fetch providers only; ordering lives in Settings) */}
      {isSearchProvider && (() => {
        const roles = provider.roles && provider.roles.length > 0
          ? provider.roles
          : provider.category === "fetch"
            ? ["fetch"]
            : ["search"];
        const hasSearchRole = roles.includes("search");
        const hasFetchRole = roles.includes("fetch");
        return (
        <Card
          title="Example Request & Playground"
          icon="travel_explore"
        >
          <div className="flex flex-col gap-5 text-sm">
            {(provider.apiKeyUrl || provider.website) && (
              <p className="text-xs text-text-muted">
                {t("providers.searchPricingHint")}{" "}
                {provider.apiKeyUrl && (
                  <a className="text-primary underline" href={provider.apiKeyUrl} target="_blank" rel="noreferrer">
                    {t("providers.getApiKey")}
                  </a>
                )}
                {provider.website && (
                  <>
                    {" · "}
                    <a className="text-primary underline" href={provider.website} target="_blank" rel="noreferrer">
                      {t("providers.website")}
                    </a>
                  </>
                )}
              </p>
            )}

            {hasSearchRole && searchConfig?.example && (
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between">
                  <p className="text-xs font-semibold uppercase tracking-wide text-text-muted">
                    {t("providers.searchExample")} (POST /v1/search)
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard.writeText(searchConfig?.example?.curl ?? "");
                      notify("success", t("common.copied"));
                    }}
                    className="inline-flex items-center gap-1 text-[11px] text-text-muted hover:text-text-main cursor-pointer"
                  >
                    <span className="material-symbols-outlined text-[14px]">content_copy</span>
                    {t("common.copy")}
                  </button>
                </div>
                <pre className="overflow-auto rounded-xl border border-border-subtle bg-bg p-3 text-[11px] leading-relaxed font-mono text-text-main whitespace-pre-wrap break-all">
                  {searchConfig?.example?.curl ?? ""}
                </pre>
              </div>
            )}

            {hasFetchRole && searchConfig?.fetchExample && (
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between">
                  <p className="text-xs font-semibold uppercase tracking-wide text-text-muted">
                    {t("providers.searchExample")} (POST /v1/web/fetch)
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard.writeText(searchConfig?.fetchExample?.curl ?? "");
                      notify("success", t("common.copied"));
                    }}
                    className="inline-flex items-center gap-1 text-[11px] text-text-muted hover:text-text-main cursor-pointer"
                  >
                    <span className="material-symbols-outlined text-[14px]">content_copy</span>
                    {t("common.copy")}
                  </button>
                </div>
                <pre className="overflow-auto rounded-xl border border-border-subtle bg-bg p-3 text-[11px] leading-relaxed font-mono text-text-main whitespace-pre-wrap break-all">
                  {searchConfig?.fetchExample?.curl ?? ""}
                </pre>
              </div>
            )}

            {hasSearchRole && (
              <div className="flex flex-col gap-2 pt-2 border-t border-border-subtle">
                <p className="text-xs font-semibold uppercase tracking-wide text-text-muted">
                  {t("settings.testSearch")}
                </p>
                <div className="flex flex-col sm:flex-row gap-2">
                  <Input
                    className="flex-1"
                    placeholder={t("settings.testQueryPlaceholder")}
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                  />
                  <div className="flex gap-2">
                    <Button
                      variant="secondary"
                      icon="search"
                      onClick={handleTestSearch}
                      loading={searchTesting}
                      disabled={!searchQuery.trim()}
                    >
                      {t("settings.testSearch")}
                    </Button>
                    {(searchResult || searchQuery) && (
                      <Button variant="ghost" onClick={handleClearSearchTest}>
                        {t("settings.clearTestResults")}
                      </Button>
                    )}
                  </div>
                </div>
                {searchResult && (
                  <div className="p-3 rounded-xl bg-bg border border-border-subtle flex flex-col gap-2">
                    <div className="flex items-center gap-2 text-xs text-text-muted">
                      <Badge variant="primary" size="sm">
                        {searchResult.engine}
                      </Badge>
                      {searchResult.took_ms !== undefined && <span>{searchResult.took_ms}ms</span>}
                      <span>· {searchResult.results.length} result(s)</span>
                    </div>
                    {searchResult.results.map((r, i) => (
                      <div key={i} className="text-xs border-t border-border-subtle pt-2 first:border-t-0 first:pt-0">
                        <div className="font-semibold text-text-main">{r.title}</div>
                        <div className="font-mono text-[11px] text-primary truncate">{r.url}</div>
                        <p className="text-text-muted line-clamp-2 mt-0.5">{r.content}</p>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {hasFetchRole && (
              <div className="flex flex-col gap-2 pt-2 border-t border-border-subtle">
                <p className="text-xs font-semibold uppercase tracking-wide text-text-muted">
                  Test Fetch
                </p>
                <div className="flex flex-col sm:flex-row gap-2">
                  <Input
                    className="flex-1"
                    placeholder="https://example.com"
                    value={fetchUrl}
                    onChange={(e) => setFetchUrl(e.target.value)}
                  />
                  <div className="flex gap-2">
                    <Button
                      variant="secondary"
                      icon="language"
                      onClick={handleTestFetch}
                      loading={fetchTesting}
                      disabled={!fetchUrl.trim()}
                    >
                      Test Fetch
                    </Button>
                    {(fetchResult || fetchUrl) && (
                      <Button variant="ghost" onClick={handleClearFetchTest}>
                        {t("settings.clearTestResults")}
                      </Button>
                    )}
                  </div>
                </div>
                {fetchResult && (
                  <div className="p-3 rounded-xl bg-bg border border-border-subtle flex flex-col gap-2">
                    <div className="flex items-center gap-2 text-xs text-text-muted">
                      <Badge variant="primary" size="sm">
                        {fetchResult.provider}
                      </Badge>
                      {fetchResult.took_ms !== undefined && <span>{fetchResult.took_ms}ms</span>}
                    </div>
                    <div className="text-xs font-semibold text-text-main">{fetchResult.title}</div>
                    <div className="font-mono text-[11px] text-primary truncate">{fetchResult.url}</div>
                    <pre className="text-[11px] text-text-muted whitespace-pre-wrap max-h-48 overflow-auto rounded-lg bg-surface-2/40 p-2 font-mono">
                      {fetchResult.content.slice(0, 1500)}
                    </pre>
                  </div>
                )}
              </div>
            )}
          </div>
        </Card>
        );
      })()}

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
                {testing && testProgress
                  ? `Tested ${testProgress.tested} / ${testProgress.total}`
                  : t("providers.testModels")}
              </Button>
              {failedModelsForDisable.qualifying.length > 0 && (
                <Button
                  size="sm"
                  variant="secondary"
                  icon="block"
                  onClick={() => setDisableFailedOpen(true)}
                  disabled={testing || disablingFailed}
                  className="text-red-500"
                >
                  {t("providers.disableFailedModels", {
                    count: failedModelsForDisable.qualifying.length,
                  })}
                </Button>
              )}
              <Button
                size="sm"
                variant="secondary"
                icon="hub"
                onClick={handleSyncRoutes}
                loading={syncingRoutes !== null}
              >
                {syncingRoutes !== null ? t("providers.syncingRoutes", { count: syncingRoutes }) : t("providers.syncRoutes")}
              </Button>
              <Button
                size="sm"
                variant="secondary"
                icon="refresh"
                onClick={handleForceRefreshDict}
                loading={refreshingDict}
              >
                {t("providers.forceDict")}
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

                // The badge reads `model:meta`, which only exists once a row has
                // been classified. An explicit override sets `src = 0`, so when
                // nothing is found the modal opens with kind 0 (nothing
                // auto-applies), but the label says "unclassified": missing
                // data is not the same as a known "not routable" tuple.
                const realMeta = metaFor(provider.id, m);
                const meta = realMeta ?? { kind: KIND_BITS.none, caps: 0, ctx: 0, src: SRC_UNCLASSIFIED };
                // Rows without meta (unclassified) stay testable.
                const testable = isTestableMeta(metaFor(provider.id, m));
                const testError = tr && !tr.success && tr.error ? formatModelTestError(tr.error) : null;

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
                          {/* The page is already the provider: do not repeat
                              `cloudflare-ai/@cf/...` (copy still copies it). */}
                          {m}
                        </code>
                        {!isKnown && (
                          <Badge variant="info" size="sm">
                            discovered
                          </Badge>
                        )}
                        {realMeta && (
                          <span className="inline-flex items-center gap-1.5">
                            {(realMeta.caps & CAP_BITS.vision) !== 0 && (
                              <span
                                title="Vision"
                                aria-label="Vision"
                                className="inline-flex items-center text-sky-400"
                              >
                                <svg className="w-[15px] h-[15px]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                  <path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0" />
                                  <circle cx="12" cy="12" r="3" />
                                </svg>
                              </span>
                            )}
                            {(realMeta.caps & CAP_BITS.reasoning) !== 0 && (
                              <span
                                title="Reasoning"
                                aria-label="Reasoning"
                                className="inline-flex items-center text-amber-400"
                              >
                                <svg className="w-[15px] h-[15px]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                  <path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z" />
                                  <path d="M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z" />
                                  <path d="M15 13a4.5 4.5 0 0 1-3-4 4.5 4.5 0 0 1-3 4" />
                                  <path d="M17.599 6.5a3 3 0 0 0 .399-1.375" />
                                  <path d="M6.003 5.125A3 3 0 0 0 6.401 6.5" />
                                  <path d="M3.477 10.896a4 4 0 0 1 .585-.396" />
                                  <path d="M19.938 10.5a4 4 0 0 1 .585.396" />
                                  <path d="M6 18a4 4 0 0 1-1.967-.516" />
                                  <path d="M19.967 17.484A4 4 0 0 1 18 18" />
                                </svg>
                              </span>
                            )}
                            {(realMeta.caps & CAP_BITS.tools) !== 0 && (
                              <span
                                title="Tool calling"
                                aria-label="Tool calling"
                                className="inline-flex items-center text-emerald-400"
                              >
                                <svg className="w-[14px] h-[14px]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                  <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />
                                </svg>
                              </span>
                            )}
                            {realMeta.kind !== KIND_BITS.chat && (
                              <Badge variant="default" size="sm">
                                {metaKindLabel(realMeta)}
                              </Badge>
                            )}
                          </span>
                        )}
                        {tr ? (
                          <Badge variant={tr.success ? "success" : "error"} size="sm">
                            {tr.success ? `${tr.latency_ms}ms` : `${tr.status} ${tr.classification}`}
                          </Badge>
                        ) : notTestedModels.has(m) ? (
                          <Badge variant="warning" size="sm">
                            not tested
                          </Badge>
                        ) : null}
                      </div>
                      {tr?.output && (
                        <p className="text-[11px] text-text-muted truncate mt-0.5" title={tr.output}>{tr.output}</p>
                      )}
                      {testError && testError.message && (
                        <div className="mt-1">
                          {/* One shared error block everywhere: status +
                              classification + retryable + message + raw JSON. */}
                          <ErrorDetail
                            compact
                            value={{
                              status: tr?.status,
                              classification: tr?.classification,
                              retryable: tr?.retryable,
                              message: testError.message,
                              upstream: testError.hasDetails ? testError.details : tr?.upstream || undefined,
                              at: tr?.testedAt,
                            }}
                          />
                        </div>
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
                        disabled={testing || isRowTesting || !testable}
                        className="p-1.5 rounded-lg text-text-muted hover:text-primary hover:bg-surface-2 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                        title={testable ? "Test model" : t("providers.kindNotTested")}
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
        proxyPools={proxyPools}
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

      {/* Disable models that failed the last test */}
      <Modal
        isOpen={disableFailedOpen}
        onClose={() => setDisableFailedOpen(false)}
        title={t("providers.disableFailedTitle")}
        size="lg"
      >
        <div className="flex flex-col gap-3 text-sm">
          <p className="text-text-muted">{t("providers.disableFailedIntro")}</p>
          <div className="max-h-64 overflow-y-auto rounded-xl border border-border-subtle divide-y divide-border-subtle">
            {failedModelsForDisable.qualifying.map((result) => (
              <div key={result.model} className="flex items-center justify-between gap-2 px-3 py-2">
                <code className="min-w-0 truncate text-xs font-mono text-text-main">{result.model}</code>
                <Badge variant="error" size="sm">
                  {result.status} {result.classification}
                </Badge>
              </div>
            ))}
          </div>
          {failedModelsForDisable.other.length > 0 && (
            <div className="rounded-xl border border-border-subtle bg-surface-2/60 px-3 py-2 text-xs text-text-muted">
              <p className="font-medium text-text-main">{t("providers.disableFailedOther")}</p>
              <ul className="mt-1 space-y-0.5 font-mono">
                {failedModelsForDisable.other.map((result) => (
                  <li key={result.model}>
                    {result.model} — {result.status} {result.classification || t("providers.disableFailedUnclassified")}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {failedModelsForDisable.transient.length > 0 && (
            <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-600 dark:text-amber-400">
              <p className="font-medium">{t("providers.disableFailedTransient")}</p>
              <ul className="mt-1 space-y-0.5 font-mono">
                {failedModelsForDisable.transient.map((result) => (
                  <li key={result.model}>
                    {result.model} — {result.status} {result.classification}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div className="flex justify-end gap-2 pt-1">
            <Button variant="ghost" onClick={() => setDisableFailedOpen(false)}>
              {t("common.cancel")}
            </Button>
            <Button variant="danger" onClick={handleDisableFailedModels} loading={disablingFailed}>
              {t("providers.disableFailedConfirm", {
                count: failedModelsForDisable.qualifying.length,
              })}
            </Button>
          </div>
        </div>
      </Modal>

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
