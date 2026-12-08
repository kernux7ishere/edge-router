import { useEffect, useState } from "react";
import { apiFetch } from "@web/lib/api";
import { useI18n } from "@web/i18n";
import { useToast } from "@web/lib/toast";
import Modal from "@web/components/ui/Modal";
import Button from "@web/components/ui/Button";
import Input from "@web/components/ui/Input";
import Badge from "@web/components/ui/Badge";
import Select from "@web/components/ui/Select";
import type { ProxyPool } from "@web/lib/api";

export interface EditableConnection {
  id: string;
  index: number;
  name: string;
  priority: number;
  email?: string;
  proxyPoolId?: string;
}

export default function EditConnectionModal({
  isOpen,
  providerId,
  isOAuth = false,
  maxPriority,
  connection,
  proxyPools = [],
  onSaved,
  onClose,
}: {
  isOpen: boolean;
  providerId: string;
  isOAuth?: boolean;
  maxPriority?: number;
  connection: EditableConnection | null;
  proxyPools?: ProxyPool[];
  onSaved: () => Promise<void> | void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const { notify } = useToast();

  const [name, setName] = useState("");
  const [priority, setPriority] = useState("1");
  const [proxyPoolId, setProxyPoolId] = useState("");
  // The value the connection held when the modal opened. The pool override is
  // only sent when the user actually changed it, so editing the name/priority
  // never resets a saved per-connection pool back to "Inherit".
  const [initialProxyPoolId, setInitialProxyPoolId] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [validating, setValidating] = useState(false);
  const [validationResult, setValidationResult] = useState<"success" | "failed" | null>(null);
  const [validationError, setValidationError] = useState("");
  const [saving, setSaving] = useState(false);

  // Reset the form only when the modal opens or targets a different connection.
  // Keying on the object identity would wipe in-progress edits whenever the
  // parent passes a re-created but equivalent object.
  const connectionId = connection?.id ?? "";
  useEffect(() => {
    if (isOpen && connection) {
      setName(connection.name || "");
      setPriority(String(connection.priority || 1));
      setProxyPoolId(connection.proxyPoolId || "");
      setInitialProxyPoolId(connection.proxyPoolId || "");
      setApiKey("");
      setValidationResult(null);
      setValidationError("");
    }
    // Intentionally keyed on the id, not the object: re-seed only when the
    // modal opens or switches to a different connection.
  }, [isOpen, connectionId]);

  if (!connection) return null;

  const handleCheck = async () => {
    if (!apiKey.trim()) return;
    setValidating(true);
    setValidationResult(null);
    setValidationError("");
    try {
      const res = await apiFetch<{ ok: boolean; valid: boolean; error?: string }>(
        `/api/admin/providers/${encodeURIComponent(providerId)}/validate`,
        {
          method: "POST",
          body: JSON.stringify({ apiKey: apiKey.trim() }),
        }
      );
      setValidationResult(res.valid ? "success" : "failed");
      if (!res.valid && res.error) setValidationError(res.error);
    } catch (err: any) {
      setValidationResult("failed");
      setValidationError(err.message || "Validation failed");
    } finally {
      setValidating(false);
    }
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      // P2-4: clamp to the highest valid slot (the connection count); `max` on
      // the input is only a hint the browser does not enforce on typed input.
      const rawPriority = Number.parseInt(priority, 10) || 1;
      const highest = Math.max(1, maxPriority ?? rawPriority);
      const parsedPriority = Math.min(highest, Math.max(1, rawPriority));
      const poolChanged = proxyPoolId.trim() !== initialProxyPoolId;
      await apiFetch(`/api/admin/providers/${encodeURIComponent(providerId)}/keys`, {
        method: "PATCH",
        body: JSON.stringify({
          id: connection.id,
          index: connection.index,
          name: name.trim() || connection.name,
          priority: parsedPriority,
          // Send only when changed; an empty value means "Inherit" explicitly.
          ...(poolChanged ? { proxyPoolId: proxyPoolId.trim() } : {}),
          ...(!isOAuth && apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        }),
      });
      notify("success", "Connection updated");
      await onSaved();
      onClose();
    } catch (err: any) {
      notify("error", err.message || "Failed to update connection");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={t("providers.editConnection")}
      size="md"
    >
      <div className="flex flex-col gap-4">
        <Input
          label={t("providers.keyName")}
          placeholder={isOAuth ? "Account name" : "Production Key"}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />

        {isOAuth && connection.email && (
          <div className="p-3 rounded-[10px] bg-surface-2/70 border border-border-subtle">
            <p className="text-xs text-text-muted mb-0.5">Email</p>
            <p className="text-sm font-medium text-text-main">{connection.email}</p>
          </div>
        )}

        <Input
          label={t("providers.priority")}
          type="number"
          min={1}
          max={maxPriority}
          value={priority}
          onChange={(e) => setPriority(e.target.value)}
          hint={maxPriority ? t("providers.priorityHint", { max: Math.max(1, maxPriority) }) : undefined}
        />

  <Select
    label={t("providers.proxyPoolOverride")}
    value={proxyPoolId}
    onChange={(event) => setProxyPoolId(event.target.value)}
    options={[
      { value: "", label: t("providers.proxyPoolInherit") },
      { value: "none", label: t("providers.proxyPoolNone") },
      ...proxyPools.map((pool) => ({ value: pool.id, label: pool.name })),
    ]}
    hint={t("providers.proxyPoolOverrideHint")}
  />

        {!isOAuth && (
          <>
            <div className="flex items-end gap-2">
              <Input
                label={t("providers.apiKey")}
                type="password"
                placeholder="Enter new API key"
                hint={t("providers.leaveBlankKey")}
                value={apiKey}
                onChange={(e) => {
                  setApiKey(e.target.value);
                  setValidationResult(null);
                  setValidationError("");
                }}
                className="flex-1"
              />
              <Button
                variant="secondary"
                onClick={handleCheck}
                disabled={!apiKey.trim() || validating || saving}
                loading={validating}
              >
                {validating ? t("providers.checking") : t("providers.check")}
              </Button>
            </div>
            {validationResult && (
              <div className="flex items-center gap-2 flex-wrap">
                <Badge variant={validationResult === "success" ? "success" : "error"} size="sm">
                  {validationResult === "success" ? t("providers.valid") : t("providers.invalid")}
                </Badge>
                {validationError && (
                  <span className="text-xs text-red-500 break-words">{validationError}</span>
                )}
              </div>
            )}
          </>
        )}

        <div className="flex gap-2 pt-1">
          <Button onClick={handleSave} fullWidth loading={saving}>
            {t("common.save")}
          </Button>
          <Button onClick={onClose} variant="ghost" fullWidth>
            {t("common.cancel")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
