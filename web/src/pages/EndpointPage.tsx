import { useEffect, useState } from "react";
import {
  apiFetch,
  type AdminConfigResponse,
  type ComboConfig,
  type ProviderItem,
  type VirtualKeyItem,
} from "@web/lib/api";
import { useI18n } from "@web/i18n";
import { useToast } from "@web/lib/toast";
import Card from "@web/components/ui/Card";
import Button from "@web/components/ui/Button";
import Input from "@web/components/ui/Input";
import Badge from "@web/components/ui/Badge";
import Toggle from "@web/components/ui/Toggle";
import Modal, { ConfirmModal } from "@web/components/ui/Modal";
import KeyAccessControls from "@web/components/endpoint/KeyAccessControls";

const GATEWAY_ENDPOINTS: Array<{ label: string; path: string; primary?: boolean }> = [
  { label: "Base URL", path: "/v1", primary: true },
  { label: "Chat", path: "/v1/chat/completions" },
  { label: "Messages", path: "/v1/messages" },
  { label: "Responses", path: "/v1/responses" },
  { label: "Web Search", path: "/v1/search" },
  { label: "Web Fetch", path: "/v1/web/fetch" },
  { label: "Images", path: "/v1/images/generations" },
  { label: "Text-to-Speech", path: "/v1/audio/speech" },
  { label: "Speech-to-Text", path: "/v1/audio/transcriptions" },
  { label: "MCP SSE", path: "/api/mcp/sse" },
];

function maskKey(fullKey: string): string {
  if (!fullKey || fullKey.length <= 10) return fullKey || "";
  return fullKey.slice(0, 6) + "•".repeat(Math.min(12, fullKey.length - 10)) + fullKey.slice(-4);
}

function isKeyRestricted(vk: VirtualKeyItem): boolean {
  if (typeof vk.restricted === "boolean") return vk.restricted;
  const list = vk.allowedModels || [];
  return list.length > 0 && !list.includes("*");
}

function EndpointRow({
  label,
  path,
  fullUrl,
  primary,
  copiedId,
  onCopy,
  copyLabel,
  copiedLabel,
}: {
  label: string;
  path: string;
  fullUrl: string;
  primary?: boolean;
  copiedId: string;
  onCopy: (text: string, id: string) => void;
  copyLabel: string;
  copiedLabel: string;
}) {
  const isCopied = copiedId === path;
  return (
    <div className="flex items-center justify-between gap-3 px-3 py-2 rounded-[10px] bg-surface-2/70 border border-border-subtle hover:border-brand-500/30 transition-colors">
      <div className="flex items-center gap-2.5 min-w-0">
        <span
          className={`text-xs font-medium px-2 py-0.5 rounded-md shrink-0 min-w-[108px] text-center ${
            primary
              ? "bg-brand-500/15 text-brand-600 dark:text-brand-300 font-semibold"
              : "bg-surface text-text-muted border border-border-subtle"
          }`}
        >
          {label}
        </span>
        <code className="text-xs sm:text-sm font-mono text-text-main truncate">{path}</code>
      </div>
      <button
        type="button"
        onClick={() => onCopy(fullUrl, path)}
        className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-xs font-medium text-text-muted hover:text-primary hover:bg-surface transition-colors shrink-0 cursor-pointer"
        title={fullUrl}
      >
        <span className="material-symbols-outlined text-[16px]">
          {isCopied ? "check" : "content_copy"}
        </span>
        <span className="hidden sm:inline">{isCopied ? copiedLabel : copyLabel}</span>
      </button>
    </div>
  );
}

export default function EndpointPage() {
  const { t } = useI18n();
  const { notify } = useToast();
  const origin = typeof window !== "undefined" ? window.location.origin : "";

  const [keys, setKeys] = useState<VirtualKeyItem[]>([]);
  const [providers, setProviders] = useState<ProviderItem[]>([]);
  const [combos, setCombos] = useState<ComboConfig[]>([]);
  const [loading, setLoading] = useState(true);
  const [copiedId, setCopiedId] = useState("");
  const [visibleKeys, setVisibleKeys] = useState<Set<string>>(new Set());

  // Create / Edit modal
  const [modalOpen, setModalOpen] = useState(false);
  const [editingKey, setEditingKey] = useState<VirtualKeyItem | null>(null);
  const [formName, setFormName] = useState("");
  const [formRpm, setFormRpm] = useState("");
  const [formDailyBudget, setFormDailyBudget] = useState("");
  const [formMonthlyBudget, setFormMonthlyBudget] = useState("");
  const [formRestricted, setFormRestricted] = useState(false);
  const [formAllowedModels, setFormAllowedModels] = useState<string[]>(["*"]);
  const [saving, setSaving] = useState(false);

  // One-time created key reveal
  const [revealedKey, setRevealedKey] = useState<string | null>(null);

  // Confirm delete modal
  const [deleteTarget, setDeleteTarget] = useState<VirtualKeyItem | null>(null);
  const [deleting, setDeleting] = useState(false);

  const loadAll = async () => {
    try {
      const [keysRes, cfgRes, combosRes] = await Promise.all([
        apiFetch<{ keys: VirtualKeyItem[] }>("/api/admin/virtual-keys"),
        apiFetch<AdminConfigResponse>("/api/admin/config"),
        apiFetch<{ combos: ComboConfig[] }>("/api/admin/combos"),
      ]);
      setKeys(keysRes.keys || []);
      setProviders(cfgRes.providers || []);
      setCombos(combosRes.combos || []);
    } catch (err: any) {
      notify("error", err.message || "Failed to load API keys");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadAll();
  }, []);

  const handleCopy = async (text: string, id: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      setTimeout(() => setCopiedId(""), 1800);
    } catch {
      notify("warning", "Clipboard access blocked");
    }
  };

  const toggleKeyVisibility = (keyId: string) => {
    setVisibleKeys((prev) => {
      const next = new Set(prev);
      if (next.has(keyId)) next.delete(keyId);
      else next.add(keyId);
      return next;
    });
  };

  const openCreate = () => {
    setEditingKey(null);
    setFormName("");
    setFormRpm("");
    setFormDailyBudget("");
    setFormMonthlyBudget("");
    setFormRestricted(false);
    setFormAllowedModels(["*"]);
    setModalOpen(true);
  };

  const openEdit = (vk: VirtualKeyItem) => {
    const restricted = isKeyRestricted(vk);
    setEditingKey(vk);
    setFormName(vk.name);
    setFormRpm(vk.rpmLimit ? String(vk.rpmLimit) : "");
    setFormDailyBudget(vk.dailyBudgetUsd ? String(vk.dailyBudgetUsd) : "");
    setFormMonthlyBudget(vk.monthlyBudgetUsd ? String(vk.monthlyBudgetUsd) : "");
    setFormRestricted(restricted);
    setFormAllowedModels(
      restricted
        ? (vk.allowedModels || []).filter((m) => m && m !== "*")
        : ["*"]
    );
    setModalOpen(true);
  };

  const handleSaveKey = async () => {
    const rpmLimit = formRpm.trim() ? Number(formRpm) : undefined;
    const dailyBudgetUsd = formDailyBudget.trim() ? Number(formDailyBudget) : undefined;
    const monthlyBudgetUsd = formMonthlyBudget.trim() ? Number(formMonthlyBudget) : undefined;
    const allowedModels = formRestricted
      ? formAllowedModels.filter((m) => m && m !== "*")
      : ["*"];

    setSaving(true);
    try {
      if (editingKey) {
        await apiFetch(`/api/admin/virtual-keys/${encodeURIComponent(editingKey.id)}`, {
          method: "PATCH",
          body: JSON.stringify({
            name: formName.trim() || editingKey.name,
            rpmLimit: rpmLimit ?? null,
            dailyBudgetUsd: dailyBudgetUsd ?? null,
            monthlyBudgetUsd: monthlyBudgetUsd ?? null,
            restricted: formRestricted,
            allowedModels,
          }),
        });
        notify("success", "API key updated");
      } else {
        const res = await apiFetch<{ ok: boolean; key: VirtualKeyItem }>("/api/admin/virtual-keys", {
          method: "POST",
          body: JSON.stringify({
            name: formName.trim() || "EdgeRouter Client",
            restricted: formRestricted,
            allowedModels,
            rpmLimit,
            dailyBudgetUsd,
            monthlyBudgetUsd,
          }),
        });
        if (res.key?.key) {
          setRevealedKey(res.key.key);
        }
        notify("success", "API key created");
      }
      setModalOpen(false);
      await loadAll();
    } catch (err: any) {
      notify("error", err.message || "Failed to save API key");
    } finally {
      setSaving(false);
    }
  };

  const handleToggleKey = async (vk: VirtualKeyItem, enabled: boolean) => {
    try {
      await apiFetch(`/api/admin/virtual-keys/${encodeURIComponent(vk.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled }),
      });
      setKeys((prev) => prev.map((k) => (k.id === vk.id ? { ...k, enabled } : k)));
    } catch (err: any) {
      notify("error", err.message || "Failed to update key");
    }
  };

  const handleDeleteKey = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await apiFetch(`/api/admin/virtual-keys/${encodeURIComponent(deleteTarget.id)}`, {
        method: "DELETE",
      });
      setVisibleKeys((prev) => {
        const next = new Set(prev);
        next.delete(deleteTarget.id);
        return next;
      });
      setDeleteTarget(null);
      notify("success", "API key deleted");
      await loadAll();
    } catch (err: any) {
      notify("error", err.message || "Failed to delete key");
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="flex flex-col gap-6">
      {/* Created key reveal banner */}
      {revealedKey && (
        <Card className="border-green-500/40 bg-green-500/5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="flex items-center gap-2 text-green-600 dark:text-green-400 font-semibold text-sm">
                <span className="material-symbols-outlined text-[18px]">key</span>
                <span>{t("endpoint.keyCreatedTitle")}</span>
              </div>
              <p className="text-xs text-text-muted mt-0.5">{t("endpoint.keyCreatedDesc")}</p>
              <code className="mt-2 block font-mono text-xs sm:text-sm bg-surface px-3 py-2 rounded-lg border border-border-subtle break-all text-text-main">
                {revealedKey}
              </code>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <Button
                size="sm"
                icon={copiedId === "revealed" ? "check" : "content_copy"}
                onClick={() => handleCopy(revealedKey, "revealed")}
              >
                {copiedId === "revealed" ? t("common.copied") : t("common.copy")}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setRevealedKey(null)}>
                {t("common.close")}
              </Button>
            </div>
          </div>
        </Card>
      )}

      {/* Gateway Endpoints */}
      <Card
        title={t("endpoint.apiEndpoints")}
        subtitle={t("endpoint.apiEndpointsDesc")}
        icon="api"
      >
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-2">
          {GATEWAY_ENDPOINTS.map((ep) => (
            <EndpointRow
              key={ep.path}
              label={ep.label}
              path={ep.path}
              fullUrl={`${origin}${ep.path}`}
              primary={ep.primary}
              copiedId={copiedId}
              onCopy={handleCopy}
              copyLabel={t("common.copy")}
              copiedLabel={t("common.copied")}
            />
          ))}
        </div>
      </Card>

      {/* API Keys */}
      <Card
        title={t("endpoint.virtualKeys")}
        subtitle={t("endpoint.virtualKeysDesc")}
        icon="vpn_key"
        action={
          <Button size="sm" icon="add" onClick={openCreate}>
            {t("endpoint.createKey")}
          </Button>
        }
      >
        {loading ? (
          <div className="py-8 text-center text-sm text-text-muted">{t("common.loading")}</div>
        ) : keys.length === 0 ? (
          <div className="py-10 text-center border border-dashed border-border rounded-xl">
            <div className="inline-flex items-center justify-center w-12 h-12 rounded-full bg-primary/10 text-primary mb-3">
              <span className="material-symbols-outlined text-[24px]">vpn_key</span>
            </div>
            <p className="text-sm font-medium text-text-main mb-3">{t("endpoint.noKeys")}</p>
            <Button size="sm" icon="add" onClick={openCreate}>
              {t("endpoint.createKey")}
            </Button>
          </div>
        ) : (
          <div className="divide-y divide-border-subtle">
            {keys.map((vk) => {
              const fullKey = vk.key || vk.id;
              const isVisible = visibleKeys.has(vk.id);
              const isKeyCopied = copiedId === `key:${vk.id}`;
              const restricted = isKeyRestricted(vk);
              const allowList = restricted
                ? (vk.allowedModels || []).filter((m) => m && m !== "*")
                : [];

              return (
                <div
                  key={vk.id}
                  className={`py-4 flex items-start justify-between gap-3 ${
                    vk.enabled ? "" : "opacity-60"
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-sm text-text-main">{vk.name}</span>
                      {vk.rpmLimit ? (
                        <Badge variant="default" size="sm">
                          {vk.rpmLimit} RPM
                        </Badge>
                      ) : null}
                      {vk.dailyBudgetUsd ? (
                        <Badge variant="info" size="sm">
                          ${vk.dailyBudgetUsd}/day
                        </Badge>
                      ) : null}
                      {vk.monthlyBudgetUsd ? (
                        <Badge variant="info" size="sm">
                          ${vk.monthlyBudgetUsd}/mo
                        </Badge>
                      ) : null}
                      {restricted && (
                        <Badge variant="warning" size="sm">
                          {t("endpoint.restrictedCount", { count: allowList.length })}
                        </Badge>
                      )}
                      {!vk.enabled && (
                        <Badge variant="warning" size="sm">
                          {t("common.inactive")}
                        </Badge>
                      )}
                    </div>

                    <div className="flex items-center gap-1.5 mt-1.5 flex-wrap">
                      <code className="text-xs font-mono px-2 py-0.5 rounded bg-surface-2 text-text-muted break-all">
                        {isVisible ? fullKey : maskKey(fullKey)}
                      </code>
                      <button
                        type="button"
                        onClick={() => toggleKeyVisibility(vk.id)}
                        className="p-1 rounded hover:bg-surface-2 text-text-muted hover:text-primary transition-colors cursor-pointer"
                        title={isVisible ? "Hide key" : "Show key"}
                        aria-label={isVisible ? "Hide key" : "Show key"}
                      >
                        <span className="material-symbols-outlined text-[16px]">
                          {isVisible ? "visibility_off" : "visibility"}
                        </span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleCopy(fullKey, `key:${vk.id}`)}
                        className="p-1 rounded hover:bg-surface-2 text-text-muted hover:text-primary transition-colors cursor-pointer"
                        title={t("common.copy")}
                        aria-label={t("common.copy")}
                      >
                        <span className="material-symbols-outlined text-[16px]">
                          {isKeyCopied ? "check" : "content_copy"}
                        </span>
                      </button>
                    </div>

                    <p className="text-xs text-text-muted mt-1">
                      Created {new Date(vk.createdAt).toLocaleDateString()}
                    </p>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0 pt-0.5">
                    <Toggle
                      size="sm"
                      checked={vk.enabled}
                      onChange={(val) => handleToggleKey(vk, val)}
                    />
                    <button
                      type="button"
                      onClick={() => openEdit(vk)}
                      className="p-1.5 rounded-lg text-text-muted hover:text-text-main hover:bg-surface-2 transition-colors cursor-pointer"
                      title={t("common.edit")}
                      aria-label={t("common.edit")}
                    >
                      <span className="material-symbols-outlined text-[18px]">edit</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setDeleteTarget(vk)}
                      className="p-1.5 rounded-lg text-red-500 hover:bg-red-500/10 transition-colors cursor-pointer"
                      title={t("common.delete")}
                      aria-label={t("common.delete")}
                    >
                      <span className="material-symbols-outlined text-[18px]">delete</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Card>

      {/* Create / Edit Key Modal */}
      <Modal
        isOpen={modalOpen}
        onClose={() => setModalOpen(false)}
        title={editingKey ? t("endpoint.editKey") : t("endpoint.createKey")}
        size="lg"
        footer={
          <>
            <Button variant="ghost" onClick={() => setModalOpen(false)}>
              {t("common.cancel")}
            </Button>
            <Button onClick={handleSaveKey} loading={saving}>
              {editingKey ? t("common.save") : t("common.create")}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-4">
          <Input
            label={t("endpoint.keyName")}
            placeholder="e.g. Claude Code Laptop"
            value={formName}
            onChange={(e) => setFormName(e.target.value)}
          />
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <Input
              label={t("endpoint.rpmLimit")}
              type="number"
              min={1}
              placeholder="60"
              value={formRpm}
              onChange={(e) => setFormRpm(e.target.value)}
            />
            <Input
              label={t("endpoint.dailyBudget")}
              type="number"
              step="0.01"
              min={0}
              placeholder="5.00"
              value={formDailyBudget}
              onChange={(e) => setFormDailyBudget(e.target.value)}
            />
            <Input
              label={t("endpoint.monthlyBudget")}
              type="number"
              step="0.01"
              min={0}
              placeholder="50.00"
              value={formMonthlyBudget}
              onChange={(e) => setFormMonthlyBudget(e.target.value)}
            />
          </div>

          <KeyAccessControls
            keyName={formName || editingKey?.name || "API Key"}
            restricted={formRestricted}
            allowedModels={formAllowedModels}
            providers={providers}
            combos={combos}
            onChange={(next) => {
              setFormRestricted(next.restricted);
              setFormAllowedModels(next.allowedModels);
            }}
          />
        </div>
      </Modal>

      {/* Delete Key Confirm Modal */}
      <ConfirmModal
        isOpen={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        onConfirm={handleDeleteKey}
        title={t("endpoint.deleteKeyTitle")}
        message={t("endpoint.deleteKeyMsg")}
        confirmText={t("common.delete")}
        cancelText={t("common.cancel")}
        loading={deleting}
      />
    </div>
  );
}
