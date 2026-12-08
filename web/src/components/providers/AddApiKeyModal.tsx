import { useEffect, useState } from "react";
import { apiFetch } from "@web/lib/api";
import { useI18n } from "@web/i18n";
import { useToast } from "@web/lib/toast";
import Modal from "@web/components/ui/Modal";
import Button from "@web/components/ui/Button";
import Input from "@web/components/ui/Input";
import Badge from "@web/components/ui/Badge";

const BULK_PLACEHOLDER = "name1|sk-key1\nname2|sk-key2\nsk-key-only-auto-named";

function planBulkEntries(
  lines: string[],
  existingNames: string[],
  startPriority: number
): Array<{ name: string; apiKey: string; priority: number }> {
  const used = new Set(existingNames.map((n) => n.trim().toLowerCase()).filter(Boolean));
  let autoIdx = 1;
  let priority = startPriority;
  const entries: Array<{ name: string; apiKey: string; priority: number }> = [];

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    let name = "";
    let apiKey = "";
    const pipeIdx = line.indexOf("|");
    if (pipeIdx !== -1) {
      name = line.slice(0, pipeIdx).trim();
      apiKey = line.slice(pipeIdx + 1).trim();
    } else {
      apiKey = line;
    }
    if (!apiKey) continue;
    if (!name) {
      while (used.has(`key ${autoIdx}`)) autoIdx++;
      name = `Key ${autoIdx++}`;
    }
    used.add(name.toLowerCase());
    entries.push({ name, apiKey, priority: priority++ });
  }
  return entries;
}

export default function AddApiKeyModal({
  isOpen,
  providerId,
  providerName,
  defaultPriority = 1,
  existingNames = [],
  onSaved,
  onClose,
}: {
  isOpen: boolean;
  providerId: string;
  providerName: string;
  defaultPriority?: number;
  existingNames?: string[];
  onSaved: () => Promise<void> | void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const { notify } = useToast();

  const [mode, setMode] = useState<"single" | "bulk">("single");
  const [name, setName] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [priority, setPriority] = useState(String(defaultPriority));
  const [bulkText, setBulkText] = useState("");
  const [validating, setValidating] = useState(false);
  const [validationResult, setValidationResult] = useState<"success" | "failed" | null>(null);
  const [validationError, setValidationError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (isOpen) {
      setMode("single");
      setName("");
      setApiKey("");
      setPriority(String(defaultPriority));
      setBulkText("");
      setValidationResult(null);
      setValidationError("");
    }
  }, [isOpen, defaultPriority]);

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

  const handleSaveSingle = async () => {
    if (!apiKey.trim()) return;
    setSaving(true);
    try {
      // P2-4: `max` on the input is not enforced by the browser; a priority
      // above the available slot would reorder keys unexpectedly. Clamp it.
      const rawPriority = Number.parseInt(priority, 10) || defaultPriority;
      const parsedPriority = Math.min(Math.max(1, defaultPriority), Math.max(1, rawPriority));
      const resolvedName = name.trim() || `Key #${defaultPriority}`;
      await apiFetch(`/api/admin/providers/${encodeURIComponent(providerId)}/keys`, {
        method: "POST",
        body: JSON.stringify({
          credentials: [
            {
              name: resolvedName,
              apiKey: apiKey.trim(),
              priority: parsedPriority,
              enabled: true,
            },
          ],
        }),
      });
      notify("success", `Added ${resolvedName}`);
      await onSaved();
      onClose();
    } catch (err: any) {
      notify("error", err.message || "Failed to add API key");
    } finally {
      setSaving(false);
    }
  };

  const handleSaveBulk = async () => {
    const entries = planBulkEntries(bulkText.split("\n"), existingNames, defaultPriority);
    if (entries.length === 0) return;
    setSaving(true);
    try {
      await apiFetch(`/api/admin/providers/${encodeURIComponent(providerId)}/keys`, {
        method: "POST",
        body: JSON.stringify({
          credentials: entries.map((e) => ({ ...e, enabled: true })),
        }),
      });
      notify("success", `Added ${entries.length} key(s)`);
      await onSaved();
      onClose();
    } catch (err: any) {
      notify("error", err.message || "Failed to add keys");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={t("providers.addApiKey", { name: providerName })}
      size="md"
    >
      <div className="flex flex-col gap-4">
        <div className="flex gap-2">
          <Button
            size="sm"
            variant={mode === "single" ? "primary" : "ghost"}
            onClick={() => setMode("single")}
          >
            {t("providers.single")}
          </Button>
          <Button
            size="sm"
            variant={mode === "bulk" ? "primary" : "ghost"}
            onClick={() => setMode("bulk")}
          >
            {t("providers.bulkAdd")}
          </Button>
        </div>

        {mode === "bulk" ? (
          <div className="flex flex-col gap-3">
            <p className="text-xs text-text-muted">{t("providers.bulkHint")}</p>
            <textarea
              rows={6}
              placeholder={BULK_PLACEHOLDER}
              value={bulkText}
              onChange={(e) => setBulkText(e.target.value)}
              className="w-full rounded-[10px] border border-border bg-surface-2 p-3 text-sm font-mono text-text-main focus:outline-none focus:ring-2 focus:ring-brand-500/30"
            />
            <div className="flex gap-2 pt-1">
              <Button
                onClick={handleSaveBulk}
                fullWidth
                loading={saving}
                disabled={!bulkText.trim()}
              >
                {t("providers.addAllKeys")}
              </Button>
              <Button onClick={onClose} variant="ghost" fullWidth>
                {t("common.cancel")}
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            <Input
              label={t("providers.keyName")}
              placeholder="Production Key"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />

            <div className="flex items-end gap-2">
              <Input
                label={t("providers.apiKey")}
                type="password"
                placeholder="sk-..."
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

            <Input
              label={t("providers.priority")}
              type="number"
              min={1}
              max={defaultPriority}
              value={priority}
              onChange={(e) => setPriority(e.target.value)}
              hint={t("providers.priorityHint", { max: Math.max(1, defaultPriority) })}
            />

            <div className="flex gap-2 pt-1">
              <Button
                onClick={handleSaveSingle}
                fullWidth
                loading={saving}
                disabled={!apiKey.trim()}
              >
                {t("common.save")}
              </Button>
              <Button onClick={onClose} variant="ghost" fullWidth>
                {t("common.cancel")}
              </Button>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
