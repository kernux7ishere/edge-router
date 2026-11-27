import { useEffect, useMemo, useState } from "react";
import {
  apiFetch,
  getStoredToken,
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
import Toggle from "@web/components/ui/Toggle";
import SegmentedControl from "@web/components/ui/SegmentedControl";
import Modal from "@web/components/ui/Modal";
import ProviderIcon from "@web/components/ui/ProviderIcon";
import AddCompatibleModal from "@web/components/providers/AddCompatibleModal";
import ProviderDetailModal from "@web/components/providers/ProviderDetailModal";

export default function ProvidersPage({
  onConfigLoaded,
}: {
  onConfigLoaded?: (cfg: AdminConfigResponse) => void;
}) {
  const { t } = useI18n();
  const { notify } = useToast();

  const [config, setConfig] = useState<AdminConfigResponse | null>(null);
  const [agyStatus, setAgyStatus] = useState<AntigravityStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);

  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<"all" | "configured" | "free" | "disabled">("all");

  const [compatibleVariant, setCompatibleVariant] = useState<"openai" | "anthropic" | null>(null);
  const [selectedProviderId, setSelectedProviderId] = useState<string | null>(null);

  // Antigravity modals
  const [importModalOpen, setImportModalOpen] = useState(false);
  const [importTokenText, setImportTokenText] = useState("");
  const [importing, setImporting] = useState(false);

  const [oauthConfigOpen, setOauthConfigOpen] = useState(false);
  const [oauthClientId, setOauthClientId] = useState("");
  const [oauthClientSecret, setOauthClientSecret] = useState("");
  const [savingOauthCfg, setSavingOauthCfg] = useState(false);

  const loadAll = async () => {
    try {
      const [cfgRes, agyRes] = await Promise.all([
        apiFetch<AdminConfigResponse>("/api/admin/config"),
        apiFetch<AntigravityStatusResponse>("/api/admin/antigravity/status"),
      ]);
      setConfig(cfgRes);
      setAgyStatus(agyRes);
      onConfigLoaded?.(cfgRes);
    } catch (err: any) {
      notify("error", err.message || "Failed to load providers");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadAll();
  }, []);

  const handleToggleProvider = async (provider: ProviderItem, enabled: boolean) => {
    try {
      await apiFetch(`/api/admin/providers/${encodeURIComponent(provider.id)}/toggle`, {
        method: "POST",
        body: JSON.stringify({ enabled }),
      });
      setConfig((prev) =>
        prev
          ? {
              ...prev,
              providers: prev.providers.map((p) => (p.id === provider.id ? { ...p, enabled } : p)),
            }
          : prev
      );
    } catch (err: any) {
      notify("error", err.message || "Failed to toggle provider");
    }
  };

  const handleConnectGoogleOAuth = () => {
    const token = getStoredToken();
    const url = `/api/oauth/antigravity/authorize?token=${encodeURIComponent(token)}`;
    window.open(url, "_blank", "noopener,noreferrer");
  };

  const handleImportAntigravity = async () => {
    if (!importTokenText.trim()) return;
    setImporting(true);
    try {
      const res = await apiFetch<{ ok: boolean; message?: string }>("/api/oauth/antigravity/import", {
        method: "POST",
        body: JSON.stringify({ token: importTokenText.trim() }),
      });
      notify("success", res.message || "Antigravity account imported");
      setImportTokenText("");
      setImportModalOpen(false);
      await loadAll();
    } catch (err: any) {
      notify("error", err.message || "Failed to import Antigravity token");
    } finally {
      setImporting(false);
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

  const filteredProviders = useMemo(() => {
    const list = config?.providers || [];
    const q = search.trim().toLowerCase();
    return list.filter((p) => {
      if (q && !p.name.toLowerCase().includes(q) && !p.id.toLowerCase().includes(q)) return false;
      if (filter === "configured") {
        const hasAgy = p.id === "antigravity" && (agyStatus?.accountCount || 0) > 0;
        return p.keyCount > 0 || hasAgy || p.id === "cloudflare-ai" || p.id === "pollinations";
      }
      if (filter === "free") return p.freeTier;
      if (filter === "disabled") return !p.enabled;
      return true;
    });
  }, [config, search, filter, agyStatus]);

  const selectedProvider = useMemo(
    () => config?.providers.find((p) => p.id === selectedProviderId) || null,
    [config, selectedProviderId]
  );

  return (
    <div className="flex flex-col gap-6">
      {/* Antigravity OAuth Pool */}
      <Card
        title={t("providers.antigravityTitle")}
        subtitle={t("providers.antigravityDesc")}
        icon="verified_user"
        action={
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" icon="login" onClick={handleConnectGoogleOAuth}>
              {t("providers.connectGoogle")}
            </Button>
            <Button size="sm" variant="secondary" icon="upload" onClick={() => setImportModalOpen(true)}>
              {t("providers.importToken")}
            </Button>
            <Button size="sm" variant="ghost" icon="tune" onClick={() => setOauthConfigOpen(true)}>
              {t("providers.oauthConfig")}
            </Button>
          </div>
        }
      >
        {!agyStatus || agyStatus.accounts.length === 0 ? (
          <div className="py-4 px-4 rounded-xl border border-dashed border-border text-xs text-text-muted flex items-center justify-between">
            <span>{t("providers.noAccounts")}</span>
            {agyStatus?.maskedClientId && (
              <span className="font-mono">Client: {agyStatus.maskedClientId}</span>
            )}
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between text-xs text-text-muted mb-1">
              <span>
                {agyStatus.accountCount} account(s) · Client: <code>{agyStatus.maskedClientId}</code>
              </span>
              <Button
                size="xs"
                variant="ghost"
                className="text-red-500"
                onClick={() => handleRemoveAgyAccount(undefined, true)}
              >
                {t("providers.removeAllAccounts")}
              </Button>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
              {agyStatus.accounts.map((acc) => (
                <div
                  key={acc.id}
                  className="flex items-center justify-between gap-3 p-3 rounded-xl bg-bg border border-border-subtle"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <ProviderIcon providerId="antigravity" size={28} />
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-text-main truncate">
                        {acc.email || `Account #${acc.index + 1}`}
                      </div>
                      <div className="text-xs font-mono text-text-muted truncate">
                        {acc.projectId} · {acc.maskedToken}
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleRemoveAgyAccount(acc.id)}
                    className="p-1.5 rounded-lg text-text-muted hover:text-red-500 hover:bg-red-500/10 transition-colors shrink-0"
                    title={t("common.remove")}
                  >
                    <span className="material-symbols-outlined text-[18px]">delete</span>
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}
      </Card>

      {/* Toolbar */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="flex flex-col sm:flex-row sm:items-center gap-3 flex-1">
          <Input
            className="sm:w-64"
            icon="search"
            placeholder={t("common.search")}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <SegmentedControl
            size="sm"
            value={filter}
            onChange={(v) => setFilter(v as any)}
            options={[
              { value: "all", label: t("providers.filterAll") },
              { value: "configured", label: t("providers.filterConfigured") },
              { value: "free", label: t("providers.filterFree") },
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

      {/* Provider Grid */}
      {loading ? (
        <div className="py-12 text-center text-sm text-text-muted">{t("common.loading")}</div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {filteredProviders.map((p) => {
            const effectiveKeys =
              p.id === "antigravity" ? Math.max(p.keyCount, agyStatus?.accountCount || 0) : p.keyCount;
            return (
              <Card key={p.id} padding="sm" className="flex flex-col justify-between gap-4">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <ProviderIcon providerId={p.id} size={36} />
                    <div className="min-w-0">
                      <h3 className="font-semibold text-sm text-text-main truncate">{p.name}</h3>
                      <p className="text-xs font-mono text-text-muted truncate">{p.id}</p>
                    </div>
                  </div>
                  <Toggle
                    size="sm"
                    checked={p.enabled}
                    onChange={(val) => handleToggleProvider(p, val)}
                  />
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant={p.freeTier ? "success" : "default"} size="sm">
                    {p.freeTier ? t("common.freeTier") : t("common.paid")}
                  </Badge>
                  <Badge variant={effectiveKeys > 0 ? "primary" : "default"} size="sm">
                    {t("providers.keysCount", { count: effectiveKeys })}
                  </Badge>
                  <Badge variant="default" size="sm">
                    {t("providers.modelsCount", { count: p.models.length })}
                  </Badge>
                  {!p.isBuiltIn && (
                    <Badge variant="info" size="sm">
                      {p.protocol}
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
                    onClick={() => setSelectedProviderId(p.id)}
                  >
                    {t("providers.manage")}
                  </Button>
                </div>
              </Card>
            );
          })}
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

      {/* Provider Detail Modal */}
      <ProviderDetailModal
        provider={selectedProvider}
        modelStates={config?.modelStates || {}}
        isOpen={Boolean(selectedProvider)}
        onClose={() => setSelectedProviderId(null)}
        onUpdated={loadAll}
      />

      {/* Import Antigravity Token Modal */}
      <Modal
        isOpen={importModalOpen}
        onClose={() => setImportModalOpen(false)}
        title={t("providers.importToken")}
        footer={
          <>
            <Button variant="ghost" onClick={() => setImportModalOpen(false)}>
              {t("common.cancel")}
            </Button>
            <Button onClick={handleImportAntigravity} loading={importing} disabled={!importTokenText.trim()}>
              {t("common.save")}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3">
          <p className="text-xs text-text-muted">
            Paste a Google OAuth callback URL (<code>http://127.0.0.1:443/callback?code=...</code>), a raw{" "}
            <code>refresh_token</code>, or a JSON credential object.
          </p>
          <textarea
            rows={4}
            placeholder='{"refresh_token": "1//...", "project_id": "..."}'
            value={importTokenText}
            onChange={(e) => setImportTokenText(e.target.value)}
            className="w-full py-2.5 px-3 text-xs font-mono text-text-main bg-surface-2 rounded-[10px] border border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500/30"
          />
        </div>
      </Modal>

      {/* Custom OAuth Client Config Modal */}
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
    </div>
  );
}
