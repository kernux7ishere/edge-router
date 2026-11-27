import { useEffect, useState } from "react";
import { apiFetch, type VirtualKeyItem } from "@web/lib/api";
import { useI18n } from "@web/i18n";
import { useToast } from "@web/lib/toast";
import Card from "@web/components/ui/Card";
import Button from "@web/components/ui/Button";
import Input from "@web/components/ui/Input";
import Badge from "@web/components/ui/Badge";
import Toggle from "@web/components/ui/Toggle";
import Modal, { ConfirmModal } from "@web/components/ui/Modal";

function EndpointRow({
  label,
  url,
  badge,
  copiedId,
  onCopy,
}: {
  label: string;
  url: string;
  badge?: string;
  copiedId: string;
  onCopy: (text: string, id: string) => void;
}) {
  const isCopied = copiedId === label;
  return (
    <div className="flex flex-col sm:flex-row sm:items-center gap-2">
      <span
        className={`text-xs font-mono px-2 py-1 rounded-md shrink-0 sm:min-w-[148px] text-center ${
          badge === "PRIMARY"
            ? "bg-brand-500/15 text-brand-600 dark:text-brand-300 font-semibold"
            : "bg-surface-2 text-text-muted"
        }`}
      >
        {label}
      </span>
      <div className="flex items-center gap-2 flex-1 min-w-0">
        <input
          value={url}
          readOnly
          className="w-full py-2 px-3 text-xs sm:text-sm font-mono text-text-main bg-surface-2 rounded-[10px] border border-transparent focus:outline-none"
        />
        <button
          type="button"
          onClick={() => onCopy(url, label)}
          className="p-2 rounded-lg hover:bg-surface-2 text-text-muted hover:text-primary transition-colors shrink-0"
          title="Copy"
        >
          <span className="material-symbols-outlined text-[18px]">
            {isCopied ? "check" : "content_copy"}
          </span>
        </button>
      </div>
    </div>
  );
}

export default function EndpointPage() {
  const { t } = useI18n();
  const { notify } = useToast();
  const origin = typeof window !== "undefined" ? window.location.origin : "";

  const [keys, setKeys] = useState<VirtualKeyItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [copiedId, setCopiedId] = useState("");

  // Create / Edit modal
  const [modalOpen, setModalOpen] = useState(false);
  const [editingKey, setEditingKey] = useState<VirtualKeyItem | null>(null);
  const [formName, setFormName] = useState("");
  const [formModels, setFormModels] = useState("*");
  const [formRpm, setFormRpm] = useState("");
  const [formDailyBudget, setFormDailyBudget] = useState("");
  const [formMonthlyBudget, setFormMonthlyBudget] = useState("");
  const [saving, setSaving] = useState(false);

  // One-time created key reveal
  const [revealedKey, setRevealedKey] = useState<string | null>(null);

  // Delete confirm
  const [deleteTarget, setDeleteTarget] = useState<VirtualKeyItem | null>(null);
  const [deleting, setDeleting] = useState(false);

  const loadKeys = async () => {
    try {
      const res = await apiFetch<{ keys: VirtualKeyItem[] }>("/api/admin/virtual-keys");
      setKeys(res.keys || []);
    } catch (err: any) {
      notify("error", err.message || "Failed to load virtual keys");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadKeys();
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

  const openCreate = () => {
    setEditingKey(null);
    setFormName("");
    setFormModels("*");
    setFormRpm("");
    setFormDailyBudget("");
    setFormMonthlyBudget("");
    setModalOpen(true);
  };

  const openEdit = (vk: VirtualKeyItem) => {
    setEditingKey(vk);
    setFormName(vk.name);
    setFormModels((vk.allowedModels || ["*"]).join(", "));
    setFormRpm(vk.rpmLimit ? String(vk.rpmLimit) : "");
    setFormDailyBudget(vk.dailyBudgetUsd ? String(vk.dailyBudgetUsd) : "");
    setFormMonthlyBudget(vk.monthlyBudgetUsd ? String(vk.monthlyBudgetUsd) : "");
    setModalOpen(true);
  };

  const handleSaveKey = async () => {
    const allowedModels = formModels
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const rpmLimit = formRpm.trim() ? Number(formRpm) : undefined;
    const dailyBudgetUsd = formDailyBudget.trim() ? Number(formDailyBudget) : undefined;
    const monthlyBudgetUsd = formMonthlyBudget.trim() ? Number(formMonthlyBudget) : undefined;

    setSaving(true);
    try {
      if (editingKey) {
        await apiFetch(`/api/admin/virtual-keys/${encodeURIComponent(editingKey.id)}`, {
          method: "PATCH",
          body: JSON.stringify({
            name: formName.trim() || editingKey.name,
            allowedModels: allowedModels.length ? allowedModels : ["*"],
            rpmLimit: rpmLimit ?? null,
            dailyBudgetUsd: dailyBudgetUsd ?? null,
            monthlyBudgetUsd: monthlyBudgetUsd ?? null,
          }),
        });
        notify("success", "Virtual key updated");
      } else {
        const res = await apiFetch<{ ok: boolean; key: VirtualKeyItem }>("/api/admin/virtual-keys", {
          method: "POST",
          body: JSON.stringify({
            name: formName.trim() || "EdgeRouter Client",
            allowedModels: allowedModels.length ? allowedModels : ["*"],
            rpmLimit,
            dailyBudgetUsd,
            monthlyBudgetUsd,
          }),
        });
        if (res.key?.key) {
          setRevealedKey(res.key.key);
        }
        notify("success", "Virtual key created");
      }
      setModalOpen(false);
      await loadKeys();
    } catch (err: any) {
      notify("error", err.message || "Failed to save virtual key");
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
      setDeleteTarget(null);
      notify("success", "Virtual key revoked");
      await loadKeys();
    } catch (err: any) {
      notify("error", err.message || "Failed to delete key");
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="flex flex-col gap-6">
      {/* One-time full key reveal banner */}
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
        <div className="flex flex-col gap-2.5">
          <EndpointRow
            label="OpenAI Base"
            url={`${origin}/v1`}
            badge="PRIMARY"
            copiedId={copiedId}
            onCopy={handleCopy}
          />
          <EndpointRow
            label="Chat Completions"
            url={`${origin}/v1/chat/completions`}
            copiedId={copiedId}
            onCopy={handleCopy}
          />
          <EndpointRow
            label="Anthropic Messages"
            url={`${origin}/v1/messages`}
            copiedId={copiedId}
            onCopy={handleCopy}
          />
          <EndpointRow
            label="Responses API"
            url={`${origin}/v1/responses`}
            copiedId={copiedId}
            onCopy={handleCopy}
          />
          <EndpointRow
            label="VS Code Alias"
            url={`${origin}/api/v1/vscode/<token>/v1`}
            copiedId={copiedId}
            onCopy={handleCopy}
          />
          <EndpointRow
            label="Web Search"
            url={`${origin}/v1/search`}
            copiedId={copiedId}
            onCopy={handleCopy}
          />
          <EndpointRow
            label="Web Fetch"
            url={`${origin}/v1/web/fetch`}
            copiedId={copiedId}
            onCopy={handleCopy}
          />
          <EndpointRow
            label="Images"
            url={`${origin}/v1/images/generations`}
            copiedId={copiedId}
            onCopy={handleCopy}
          />
          <EndpointRow
            label="Audio TTS / STT"
            url={`${origin}/v1/audio/speech`}
            copiedId={copiedId}
            onCopy={handleCopy}
          />
          <EndpointRow
            label="MCP SSE"
            url={`${origin}/api/mcp/sse`}
            copiedId={copiedId}
            onCopy={handleCopy}
          />
        </div>
      </Card>

      {/* Virtual API Keys */}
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
          <div className="py-8 text-center border border-dashed border-border rounded-xl text-sm text-text-muted">
            {t("endpoint.noKeys")}
          </div>
        ) : (
          <div className="divide-y divide-border-subtle">
            {keys.map((vk) => (
              <div
                key={vk.id}
                className="py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-sm text-text-main">{vk.name}</span>
                    <code className="text-xs font-mono px-2 py-0.5 rounded bg-surface-2 text-text-muted">
                      {vk.keyPreview}
                    </code>
                    <Badge variant={vk.enabled ? "success" : "default"} size="sm" dot>
                      {vk.enabled ? t("common.active") : t("common.inactive")}
                    </Badge>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 mt-1.5 text-xs text-text-muted">
                    <span>Models: {(vk.allowedModels || ["*"]).join(", ")}</span>
                    {vk.rpmLimit ? <span>· {vk.rpmLimit} RPM</span> : null}
                    {vk.dailyBudgetUsd ? <span>· ${vk.dailyBudgetUsd}/day</span> : null}
                    {vk.monthlyBudgetUsd ? <span>· ${vk.monthlyBudgetUsd}/mo</span> : null}
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <Toggle
                    size="sm"
                    checked={vk.enabled}
                    onChange={(val) => handleToggleKey(vk, val)}
                  />
                  <Button size="xs" variant="ghost" icon="edit" onClick={() => openEdit(vk)}>
                    {t("common.edit")}
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    icon="delete"
                    className="text-red-500 hover:text-red-600"
                    onClick={() => setDeleteTarget(vk)}
                  >
                    {t("common.delete")}
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>

      {/* Create / Edit Virtual Key Modal */}
      <Modal
        isOpen={modalOpen}
        onClose={() => setModalOpen(false)}
        title={editingKey ? t("common.edit") : t("endpoint.createKey")}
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
          <Input
            label={t("endpoint.allowedModels")}
            hint={t("endpoint.allowedModelsHint")}
            placeholder="*, groq/*, omni-free"
            value={formModels}
            onChange={(e) => setFormModels(e.target.value)}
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
        </div>
      </Modal>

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
