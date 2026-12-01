import { useState } from "react";
import { apiFetch } from "@web/lib/api";
import { useToast } from "@web/lib/toast";
import { useI18n } from "@web/i18n";
import Modal from "@web/components/ui/Modal";
import Input from "@web/components/ui/Input";
import Button from "@web/components/ui/Button";
import Toggle from "@web/components/ui/Toggle";

export default function AddCompatibleModal({
  variant,
  isOpen,
  onClose,
  onCreated,
}: {
  variant: "openai" | "anthropic";
  isOpen: boolean;
  onClose: () => void;
  onCreated: () => void;
}) {
  const { t } = useI18n();
  const { notify } = useToast();

  const isAnthropic = variant === "anthropic";
  const [name, setName] = useState("");
  const [id, setId] = useState("");
  const [baseUrl, setBaseUrl] = useState(
    isAnthropic ? "https://api.anthropic.com/v1" : "https://api.openai.com/v1"
  );
  const [apiKeysText, setApiKeysText] = useState("");
  const [modelsText, setModelsText] = useState("");
  const [iconUrl, setIconUrl] = useState("");
  const [supportsTools, setSupportsTools] = useState(true);
  const [supportsVision, setSupportsVision] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async () => {
    if (!name.trim() || !baseUrl.trim()) return;
    setSubmitting(true);
    try {
      const apiKeys = apiKeysText
        .split(/[\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const models = modelsText
        .split(/[\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean);

      const res = await apiFetch<{ ok: boolean; message?: string }>("/api/admin/providers", {
        method: "POST",
        body: JSON.stringify({
          name: name.trim(),
          id: id.trim() || undefined,
          baseUrl: baseUrl.trim(),
          protocol: variant,
          apiKeys,
          models,
          freeTier: false,
          supportsStreaming: true,
          supportsTools,
          supportsVision,
          iconUrl: iconUrl.trim() || undefined,
        }),
      });
      notify("success", res.message || "Provider saved");
      setName("");
      setId("");
      setApiKeysText("");
      setModelsText("");
      setIconUrl("");
      onCreated();
      onClose();
    } catch (err: any) {
      notify("error", err.message || "Failed to create provider");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={isAnthropic ? t("providers.addAnthropic") : t("providers.addOpenAI")}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button
            onClick={handleSubmit}
            loading={submitting}
            disabled={!name.trim() || !baseUrl.trim()}
          >
            {t("common.create")}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Input
          label="Name"
          required
          placeholder={isAnthropic ? "Anthropic Compatible (Prod)" : "OpenAI Compatible (Prod)"}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <Input
          label="Provider ID / Prefix (optional)"
          placeholder={isAnthropic ? "ac-prod" : "oc-prod"}
          hint="Used as model prefix (e.g. oc-prod/my-model). Auto-generated from name if omitted."
          value={id}
          onChange={(e) => setId(e.target.value)}
        />
        <Input
          label="Base URL"
          required
          placeholder={isAnthropic ? "https://api.anthropic.com/v1" : "https://api.openai.com/v1"}
          value={baseUrl}
          onChange={(e) => setBaseUrl(e.target.value)}
        />
        <Input
          label={t("providers.iconUrl")}
          placeholder="https://cdn.example.com/logo.png"
          hint={t("providers.iconUrlHint")}
          value={iconUrl}
          onChange={(e) => setIconUrl(e.target.value)}
        />
        <div className="flex flex-col gap-1.5">
          <label className="text-sm font-medium text-text-main">API Keys (optional)</label>
          <textarea
            rows={2}
            placeholder="sk-..."
            value={apiKeysText}
            onChange={(e) => setApiKeysText(e.target.value)}
            className="w-full py-2 px-3 text-sm font-mono text-text-main bg-surface-2 rounded-[10px] border border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500/30"
          />
        </div>
        <Input
          label="Models (comma-separated)"
          placeholder={isAnthropic ? "claude-sonnet-4-6" : "gpt-4o, llama-3.3-70b"}
          value={modelsText}
          onChange={(e) => setModelsText(e.target.value)}
        />
        <div className="flex flex-wrap gap-4 pt-1">
          <Toggle size="sm" checked={supportsTools} onChange={setSupportsTools} label="Tools" />
          <Toggle size="sm" checked={supportsVision} onChange={setSupportsVision} label="Vision" />
        </div>
      </div>
    </Modal>
  );
}
