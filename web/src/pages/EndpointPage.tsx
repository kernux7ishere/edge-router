import { useEffect, useMemo, useState } from "react";
import {
  apiFetch,
  type AdminConfigResponse,
  type ComboConfig,
  type ProviderItem,
  type ApiKeyItem,
} from "@web/lib/api";
import { useI18n } from "@web/i18n";
import { useToast } from "@web/lib/toast";
import { splitModelValue } from "@web/lib/modelValue";
import { buildKnownModelIndex, unknownModelValues } from "@web/lib/modelValidation";
import { validateKeyForm } from "@web/lib/keyBudgetValidation";
import Card from "@web/components/ui/Card";
import Button from "@web/components/ui/Button";
import Input from "@web/components/ui/Input";
import Badge from "@web/components/ui/Badge";
import Toggle from "@web/components/ui/Toggle";
import Modal, { ConfirmModal } from "@web/components/ui/Modal";
import ProviderIcon from "@web/components/ui/ProviderIcon";
import KeyAccessControls from "@web/components/endpoint/KeyAccessControls";

const BASE_URL_PATH = "/v1";

const GATEWAY_ENDPOINTS: Array<{
  label: string;
  path: string;
  icon: string;
  iconClass: string;
}> = [
  {
    label: "Chat",
    path: "/v1/chat/completions",
    icon: "chat",
    iconClass: "bg-blue-500/10 text-blue-500",
  },
  {
    label: "Messages",
    path: "/v1/messages",
    icon: "forum",
    iconClass: "bg-violet-500/10 text-violet-500",
  },
  {
    label: "Responses",
    path: "/v1/responses",
    icon: "code",
    iconClass: "bg-indigo-500/10 text-indigo-500",
  },
  {
    label: "Web Search",
    path: "/v1/search",
    icon: "travel_explore",
    iconClass: "bg-cyan-500/10 text-cyan-500",
  },
  {
    label: "Web Fetch",
    path: "/v1/web/fetch",
    icon: "public",
    iconClass: "bg-teal-500/10 text-teal-500",
  },
  {
    label: "Images",
    path: "/v1/images/generations",
    icon: "image",
    iconClass: "bg-purple-500/10 text-purple-500",
  },
  {
    label: "Text-to-Speech",
    path: "/v1/audio/speech",
    icon: "record_voice_over",
    iconClass: "bg-rose-500/10 text-rose-500",
  },
  {
    label: "Speech-to-Text",
    path: "/v1/audio/transcriptions",
    icon: "mic",
    iconClass: "bg-amber-500/10 text-amber-500",
  },
  {
    label: "Moderations",
    path: "/v1/moderations",
    icon: "shield",
    iconClass: "bg-orange-500/10 text-orange-500",
  },
  {
    label: "MCP SSE",
    path: "/api/mcp/sse",
    icon: "hub",
    iconClass: "bg-emerald-500/10 text-emerald-500",
  },
];

const MODEL_PREVIEW_LIMIT = 8;

/** clef-omni is served natively (POST /v1/decisions), never through the chat cascade. */
const DECIDE_PATH = "/v1/decisions";
const DECIDE_MODEL = "@cf/cloudflare/clef-omni";
const DECIDE_BODY_SAMPLE = `{
  "model": "@cf/cloudflare/clef-omni",
  "state": "...",
  "questions": {
    "q1": { "type": "noul", "instructions": "..." }
  }
}`;

function maskKey(fullKey: string): string {
  if (!fullKey || fullKey.length <= 10) return fullKey || "";
  return fullKey.slice(0, 6) + "•".repeat(Math.min(12, fullKey.length - 10)) + fullKey.slice(-4);
}

function isKeyRestricted(vk: ApiKeyItem): boolean {
  if (typeof vk.restricted === "boolean") return vk.restricted;
  const list = vk.allowedModels || [];
  return list.length > 0 && !list.includes("*");
}

function EndpointRow({
  label,
  path,
  fullUrl,
  icon,
  iconClass,
  copiedId,
  onCopy,
  copyLabel,
  copiedLabel,
}: {
  label: string;
  path: string;
  fullUrl: string;
  icon: string;
  iconClass: string;
  copiedId: string;
  onCopy: (text: string, id: string) => void;
  copyLabel: string;
  copiedLabel: string;
}) {
  const isCopied = copiedId === path;
  return (
    <div className="flex items-center justify-between gap-2.5 px-3 py-2.5 rounded-[10px] bg-surface-2/70 border border-border-subtle hover:border-brand-500/30 transition-colors">
      <div className="flex items-center gap-2.5 min-w-0 flex-1">
        <span
          className={`inline-flex h-8 w-8 items-center justify-center rounded-lg shrink-0 ${iconClass}`}
        >
          <span className="material-symbols-outlined text-[17px]">{icon}</span>
        </span>
        <div className="min-w-0">
          <p className="text-xs font-semibold text-text-main">{label}</p>
          <code className="block text-[11px] sm:text-xs font-mono text-text-muted truncate" title={fullUrl}>
            {fullUrl}
          </code>
        </div>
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

  const [keys, setKeys] = useState<ApiKeyItem[]>([]);
  const [providers, setProviders] = useState<ProviderItem[]>([]);
  const [combos, setCombos] = useState<ComboConfig[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadErrors, setLoadErrors] = useState<{ keys?: string; aux?: string }>({});
  const [copiedId, setCopiedId] = useState("");
  const [visibleKeys, setVisibleKeys] = useState<Set<string>>(new Set());
  const [expandedModelKeys, setExpandedModelKeys] = useState<Set<string>>(new Set());

  // Create / Edit modal
  const [modalOpen, setModalOpen] = useState(false);
  const [editingKey, setEditingKey] = useState<ApiKeyItem | null>(null);
  const [formName, setFormName] = useState("");
  const [formRpm, setFormRpm] = useState("");
  const [formDailyBudget, setFormDailyBudget] = useState("");
  const [formMonthlyBudget, setFormMonthlyBudget] = useState("");
  const [formRestricted, setFormRestricted] = useState(false);
  const [formAllowUtilityEndpoints, setFormAllowUtilityEndpoints] = useState(false);
  const [formAllowedModels, setFormAllowedModels] = useState<string[]>(["*"]);
  const [saving, setSaving] = useState(false);

  // One-time created key reveal
  const [revealedKey, setRevealedKey] = useState<string | null>(null);

  // Confirm delete modal
  const [deleteTarget, setDeleteTarget] = useState<ApiKeyItem | null>(null);
  const [deleting, setDeleting] = useState(false);
  // P2-10: a restricted key with no allowlist entry calls nothing; Save is
  // blocked and needs an explicit confirm to save it anyway.
  const [confirmEmptyAllowlist, setConfirmEmptyAllowlist] = useState(false);

  /**
   * Loads the three sources independently: the keys list renders as soon as
   * `/virtual-keys` answers (~0.5 s live) instead of waiting for the slower
   * config read. `fresh` bypasses the server's per-isolate cache (`?fresh=1`).
   */
  const loadAll = async (options: { fresh?: boolean } = {}) => {
    setLoading(true);
    const q = options.fresh ? "?fresh=1" : "";
    const keysPromise = apiFetch<{ keys: ApiKeyItem[] }>(`/api/admin/virtual-keys${q}`)
      .then((r) => {
        setKeys(r.keys || []);
        setLoadErrors((prev) => ({ ...prev, keys: undefined }));
        return r;
      })
      .finally(() => {
        // Clear the keys spinner as soon as `/virtual-keys` resolves instead of
        // waiting on `/config` + `/combos`.
        setLoading(false);
      });
    const cfgPromise = apiFetch<AdminConfigResponse>("/api/admin/config").then((r) => {
      setProviders(r.providers || []);
      return r;
    });
    const combosPromise = apiFetch<{ combos: ComboConfig[] }>("/api/admin/combos").then((r) => {
      setCombos(r.combos || []);
      return r;
    });

    const errors: { keys?: string; aux?: string } = {};
    const [keysRes, cfgRes, combosRes] = await Promise.allSettled([keysPromise, cfgPromise, combosPromise]);
    if (keysRes.status === "rejected") errors.keys = (keysRes.reason as any)?.message || "Failed to load API keys";
    const auxMessage =
      cfgRes.status === "rejected" || combosRes.status === "rejected"
        ? ((cfgRes.status === "rejected" ? cfgRes.reason : (combosRes as PromiseRejectedResult).reason) as any)?.message ||
          "Failed to load providers and combos"
        : null;
    if (errors.keys) notify("error", errors.keys);
    if (auxMessage) {
      errors.aux = auxMessage;
      notify("warning", auxMessage);
    }
    setLoadErrors(errors);
  };

  /**
   * After a mutation: read fresh (not the cached copy) and, if the change is
   * not visible yet, retry for a short bounded time instead of trusting one
   * possibly-stale reload. Avoids overwriting optimistic UI state with stale
   * reads while KV converges.
   */
  const reloadUntil = async (visible: (keys: ApiKeyItem[]) => boolean, timeoutMs = 8_000) => {
    const started = Date.now();
    for (;;) {
      const res = await apiFetch<{ keys: ApiKeyItem[] }>(`/api/admin/virtual-keys?fresh=1`);
      const freshKeys = res.keys || [];
      if (visible(freshKeys)) {
        setKeys(freshKeys);
        return freshKeys;
      }
      if (Date.now() - started > timeoutMs) {
        return freshKeys;
      }
      await new Promise((r) => setTimeout(r, 400));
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

  const toggleModelVisibility = (keyId: string) => {
    setExpandedModelKeys((prev) => {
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
    setFormAllowUtilityEndpoints(false);
    setFormAllowedModels(["*"]);
    setConfirmEmptyAllowlist(false);
    setModalOpen(true);
  };

  const openEdit = (vk: ApiKeyItem) => {
    const restricted = isKeyRestricted(vk);
    setEditingKey(vk);
    setFormName(vk.name);
    setFormRpm(vk.rpmLimit ? String(vk.rpmLimit) : "");
    setFormDailyBudget(vk.dailyBudgetUsd ? String(vk.dailyBudgetUsd) : "");
    setFormMonthlyBudget(vk.monthlyBudgetUsd ? String(vk.monthlyBudgetUsd) : "");
    setFormRestricted(restricted);
    setFormAllowUtilityEndpoints(Boolean(vk.allowUtilityEndpoints));
    setFormAllowedModels(
      restricted
        ? (vk.allowedModels || []).filter((m) => m && m !== "*")
        : ["*"]
    );
    setConfirmEmptyAllowlist(false);
    setModalOpen(true);
  };

  const knownModelIndex = useMemo(
    () => buildKnownModelIndex(providers, combos),
    [providers, combos]
  );
  // Entries the server flagged when listing the keys (stale ids from removed
  // models). Shown as "unknown" markers, never dropped.
  const serverUnknownByKey = useMemo(
    () =>
      new Map(
        keys.map((k) => [
          k.id,
          new Set((k.unknownAllowedModels || []).map((m) => m.toLowerCase())),
        ])
      ),
    [keys]
  );

  const handleSaveKey = async () => {
    // Reject a budget that is not positive (RPM not a positive integer) instead
    // of saving it: `-5` passes the input `min` it never enforces and the server
    // treats any non-zero limit as active, bricking the key with a 402.
    const validated = validateKeyForm({
      rpm: formRpm,
      dailyBudget: formDailyBudget,
      monthlyBudget: formMonthlyBudget,
    });
    if (!validated.ok) {
      notify("error", t(`endpoint.keyError.${validated.code}` as never));
      return;
    }
    const { rpmLimit, dailyBudgetUsd, monthlyBudgetUsd } = validated;
    const allowedModels = formRestricted
      ? formAllowedModels.filter((m) => m && m !== "*")
      : ["*"];

    // P2-10: a restricted key with an empty allowlist authorizes nothing. Block
    // Save and require an explicit confirmation instead of silently creating a
    // dead key.
    if (formRestricted && allowedModels.length === 0 && !confirmEmptyAllowlist) {
      setConfirmEmptyAllowlist(true);
      notify("warning", t("endpoint.restrictedEmpty"));
      return;
    }

    // Warn (never silently drop) about allowlist entries that match no known
    // model or combo: they would never authorize anything.
    const unknownAllowed = formRestricted ? unknownModelValues(allowedModels, knownModelIndex) : [];
    if (unknownAllowed.length > 0) {
      notify(
        "warning",
        `${unknownAllowed.length} ${t("endpoint.unknownAllowedModel")}: ${unknownAllowed.join(", ")}`
      );
    }

    setSaving(true);
    try {
      if (editingKey) {
        const nextName = formName.trim() || editingKey.name;
        const res = await apiFetch<{ ok: boolean; key?: ApiKeyItem }>(
          `/api/admin/virtual-keys/${encodeURIComponent(editingKey.id)}`,
          {
            method: "PATCH",
            body: JSON.stringify({
              name: nextName,
              rpmLimit: rpmLimit ?? null,
              dailyBudgetUsd: dailyBudgetUsd ?? null,
              monthlyBudgetUsd: monthlyBudgetUsd ?? null,
              restricted: formRestricted,
              allowUtilityEndpoints: formRestricted ? formAllowUtilityEndpoints : false,
              allowedModels,
            }),
          },
        );
        const updated = res.key;
        if (updated) {
          setKeys((prev) => prev.map((k) => (k.id === updated.id ? { ...k, ...updated } : k)));
        }
        setModalOpen(false);
        setConfirmEmptyAllowlist(false);
        notify("success", "API key updated");
        await reloadUntil((list) => {
          const found = list.find((k) => k.id === editingKey.id);
          return Boolean(
            found &&
              found.name === nextName &&
              Boolean(found.restricted) === formRestricted &&
              Boolean(found.allowUtilityEndpoints) === (formRestricted ? formAllowUtilityEndpoints : false) &&
              (found.allowedModels || []).join(",") === allowedModels.join(","),
          );
        });
      } else {
        const res = await apiFetch<{ ok: boolean; key: ApiKeyItem }>("/api/admin/virtual-keys", {
          method: "POST",
          body: JSON.stringify({
            name: formName.trim() || "EdgeRouter Client",
            restricted: formRestricted,
            allowUtilityEndpoints: formRestricted ? formAllowUtilityEndpoints : false,
            allowedModels,
            rpmLimit,
            dailyBudgetUsd,
            monthlyBudgetUsd,
          }),
        });
        if (res.key?.key) {
          setRevealedKey(res.key.key);
        }
        if (res.key) {
          setKeys((prev) => [...prev.filter((k) => k.id !== res.key.id), res.key]);
        }
        setModalOpen(false);
        setConfirmEmptyAllowlist(false);
        notify("success", "API key created");
        if (res.key?.id) {
          await reloadUntil((list) => list.some((k) => k.id === res.key.id));
        } else {
          await loadAll({ fresh: true });
        }
      }
    } catch (err: any) {
      notify("error", err.message || "Failed to save API key");
    } finally {
      setSaving(false);
    }
  };

  const handleToggleKey = async (vk: ApiKeyItem, enabled: boolean) => {
    try {
      await apiFetch(`/api/admin/virtual-keys/${encodeURIComponent(vk.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled }),
      });
      setKeys((prev) => prev.map((k) => (k.id === vk.id ? { ...k, enabled } : k)));
      // Verify: re-read fresh until the server agrees (or revert on timeout).
      await reloadUntil((keys) => (keys.find((k) => k.id === vk.id)?.enabled ?? enabled) === enabled);
    } catch (err: any) {
      notify("error", err.message || "Failed to update key");
    }
  };

  const handleDeleteKey = async () => {
    if (!deleteTarget) return;
    const targetId = deleteTarget.id;
    setDeleting(true);
    try {
      await apiFetch(`/api/admin/virtual-keys/${encodeURIComponent(targetId)}`, {
        method: "DELETE",
      });
      setKeys((prev) => prev.filter((k) => k.id !== targetId));
      setVisibleKeys((prev) => {
        const next = new Set(prev);
        next.delete(targetId);
        return next;
      });
      setDeleteTarget(null);
      notify("success", "API key deleted");
      await reloadUntil((keys) => !keys.some((k) => k.id === targetId));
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
        <div className="flex flex-col gap-2">
          {/* Base URL stands alone so clients can copy it without scanning the list. */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 p-3 rounded-xl bg-primary/5 border border-primary/25">
            <div className="flex items-center gap-2.5 min-w-0">
              <span className="inline-flex h-10 w-10 items-center justify-center rounded-xl bg-primary/15 text-primary shrink-0">
                <span className="material-symbols-outlined text-[20px]">link</span>
              </span>
              <div className="min-w-0">
                <p className="text-[11px] font-semibold uppercase tracking-wider text-primary/80">
                  {t("endpoint.baseUrl")}
                </p>
                <code
                  className="block text-xs sm:text-sm font-mono text-text-main truncate"
                  title={`${origin}${BASE_URL_PATH}`}
                >
                  {origin}
                  {BASE_URL_PATH}
                </code>
              </div>
            </div>
            <button
              type="button"
              onClick={() => handleCopy(`${origin}${BASE_URL_PATH}`, BASE_URL_PATH)}
              className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold text-primary bg-primary/10 hover:bg-primary/15 transition-colors shrink-0 cursor-pointer"
              title={`${origin}${BASE_URL_PATH}`}
            >
              <span className="material-symbols-outlined text-[16px]">
                {copiedId === BASE_URL_PATH ? "check" : "content_copy"}
              </span>
              <span>
                {copiedId === BASE_URL_PATH ? t("common.copied") : t("common.copy")}
              </span>
            </button>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-2">
            {GATEWAY_ENDPOINTS.map((ep) => (
              <EndpointRow
                key={ep.path}
                label={ep.label}
                path={ep.path}
                fullUrl={`${origin}${ep.path}`}
                icon={ep.icon}
                iconClass={ep.iconClass}
                copiedId={copiedId}
                onCopy={handleCopy}
                copyLabel={t("common.copy")}
                copiedLabel={t("common.copied")}
              />
            ))}
          </div>
        </div>
      </Card>

      {/* Decision endpoint (POST /v1/decisions, clef-omni) */}
      <Card
        title={t("endpoint.decideTitle")}
        subtitle={t("endpoint.decideDesc")}
        icon="psychology"
      >
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-2">
            <EndpointRow
              label={t("endpoint.decidePath")}
              path={DECIDE_PATH}
              fullUrl={`${origin}${DECIDE_PATH}`}
              icon="psychology"
              iconClass="bg-fuchsia-500/10 text-fuchsia-500"
              copiedId={copiedId}
              onCopy={handleCopy}
              copyLabel={t("common.copy")}
              copiedLabel={t("common.copied")}
            />
            <div className="flex items-center justify-between gap-2.5 px-3 py-2.5 rounded-[10px] bg-surface-2/70 border border-border-subtle">
              <div className="min-w-0">
                <p className="text-xs font-semibold text-text-main">{t("endpoint.decideModel")}</p>
                <code className="block text-[11px] sm:text-xs font-mono text-text-muted truncate">
                  {DECIDE_MODEL}
                </code>
              </div>
              <button
                type="button"
                onClick={() => handleCopy(DECIDE_MODEL, `model:${DECIDE_MODEL}`)}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-xs font-medium text-text-muted hover:text-primary hover:bg-surface transition-colors shrink-0 cursor-pointer"
                title={DECIDE_MODEL}
              >
                <span className="material-symbols-outlined text-[16px]">
                  {copiedId === `model:${DECIDE_MODEL}` ? "check" : "content_copy"}
                </span>
                <span className="hidden sm:inline">
                  {copiedId === `model:${DECIDE_MODEL}` ? t("common.copied") : t("common.copy")}
                </span>
              </button>
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between">
              <label className="text-sm font-medium text-text-main">{t("endpoint.decideBody")}</label>
              <Button
                size="xs"
                variant="secondary"
                icon={copiedId === DECIDE_PATH ? "check" : "content_copy"}
                onClick={() => handleCopy(DECIDE_BODY_SAMPLE, DECIDE_PATH)}
              >
                {copiedId === DECIDE_PATH ? t("common.copied") : t("common.copy")}
              </Button>
            </div>
            <pre className="max-h-56 overflow-auto rounded-xl border border-border-subtle bg-bg p-3 text-[11px] leading-relaxed font-mono text-text-main whitespace-pre-wrap break-all">
              {DECIDE_BODY_SAMPLE}
            </pre>
          </div>

          <div className="flex items-start gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
            <span className="material-symbols-outlined text-[16px] shrink-0">warning</span>
            <div className="min-w-0 flex flex-col gap-1">
              <span>{t("endpoint.decideKeyNote")}</span>
              <span className="opacity-90">{t("endpoint.decideAuthNote")}</span>
            </div>
          </div>
        </div>
      </Card>

      {/* API Keys */}
      <Card
        title={t("endpoint.apiKeys")}
        subtitle={t("endpoint.apiKeysDesc")}
        icon="vpn_key"
        action={
          <Button size="sm" icon="add" onClick={openCreate}>
            {t("endpoint.createKey")}
          </Button>
        }
      >
        {loading ? (
          <div className="py-8 text-center text-sm text-text-muted">{t("common.loading")}</div>
        ) : loadErrors.keys ? (
          <div className="py-10 text-center border border-dashed border-red-500/40 rounded-xl">
            <div className="inline-flex items-center justify-center w-12 h-12 rounded-full bg-red-500/10 text-red-500 mb-3">
              <span className="material-symbols-outlined text-[24px]">error</span>
            </div>
            <p className="text-sm font-medium text-text-main mb-1">{t("endpoint.keysLoadFailed")}</p>
            <p className="text-xs text-text-muted break-words max-w-md mx-auto mb-3">{loadErrors.keys}</p>
            <Button size="sm" icon="refresh" onClick={() => void loadAll()}>
              {t("common.retry")}
            </Button>
          </div>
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
            {loadErrors.aux && (
              <div className="mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/5 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
                <span className="material-symbols-outlined text-[16px]">warning</span>
                <span className="min-w-0 break-words">{loadErrors.aux}</span>
                <button
                  type="button"
                  onClick={() => void loadAll()}
                  className="ml-auto rounded px-2 py-0.5 font-medium text-primary hover:bg-primary/10 cursor-pointer"
                >
                  {t("common.retry")}
                </button>
              </div>
            )}
            {keys.map((vk) => {
              const fullKey = vk.key || vk.id;
              const isVisible = visibleKeys.has(vk.id);
              const isKeyCopied = copiedId === `key:${vk.id}`;
              const restricted = isKeyRestricted(vk);
              const allowList = restricted ? vk.allowedModels || [] : [];
              // Unrestricted keys can call every available model, so there is
              // nothing per-key to list; only restricted keys show their allowlist.
              const keyModels = allowList;
              const modelsExpanded = expandedModelKeys.has(vk.id);
              const previewModels = modelsExpanded
                ? keyModels
                : keyModels.slice(0, MODEL_PREVIEW_LIMIT);
              const hiddenModelCount = Math.max(0, keyModels.length - MODEL_PREVIEW_LIMIT);
              const canExpandModels = keyModels.length > MODEL_PREVIEW_LIMIT;

              return (
                <div
                  key={vk.id}
                  className={`py-4 flex flex-wrap items-start justify-between gap-3 ${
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

                  {restricted && (
                    <div className="mt-2.5 w-full rounded-lg border border-border-subtle bg-surface-2/40 px-2.5 py-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="material-symbols-outlined text-[14px] text-text-muted shrink-0">
                          smart_toy
                        </span>
                        <span className="text-[11px] font-semibold text-text-main truncate">
                          {t("endpoint.allowedModels", { count: keyModels.length })}
                        </span>
                        {canExpandModels && (
                          <button
                            type="button"
                            onClick={() => toggleModelVisibility(vk.id)}
                            className="ml-auto p-0.5 rounded text-text-muted hover:text-primary hover:bg-surface transition-colors cursor-pointer shrink-0"
                            title={
                              modelsExpanded
                                ? t("endpoint.hideAllModels")
                                : t("endpoint.showAllModels")
                            }
                            aria-label={
                              modelsExpanded
                                ? t("endpoint.hideAllModels")
                                : t("endpoint.showAllModels")
                            }
                          >
                            <span className="material-symbols-outlined text-[14px]">
                              {modelsExpanded ? "visibility_off" : "visibility"}
                            </span>
                          </button>
                        )}
                      </div>

                      {keyModels.length === 0 ? (
                        <p className="mt-1 text-[11px] text-text-muted">
                          {t("endpoint.noAllowedModels")}
                        </p>
                      ) : (
                        <div
                          className={`mt-1.5 flex flex-wrap gap-1 ${
                            modelsExpanded
                              ? "max-h-44 overflow-y-auto custom-scrollbar pr-1"
                              : ""
                          }`}
                        >
                          {previewModels.map((model) => {
                            const { providerId, model: modelName, isWildcard, isCombo } = splitModelValue(
                              model,
                              providers,
                              combos
                            );
                            // Full canonical id, the one clients must send.
                            const label = isWildcard
                              ? `${providerId || modelName}/*`
                              : providerId
                                ? `${providerId}/${modelName}`
                                : modelName;
                            const isUnknown =
                              Boolean(serverUnknownByKey.get(vk.id)?.has(model.toLowerCase())) ||
                              unknownModelValues([model], knownModelIndex).length > 0;
                            return (
                              <span
                                key={model}
                                className={`inline-flex min-w-0 items-center gap-1 rounded-md border px-1.5 py-1 text-[11px] ${
                                  isUnknown
                                    ? "border-amber-500/50 bg-amber-500/10"
                                    : "border-border-subtle bg-surface-2"
                                }`}
                                title={isUnknown ? `${model} — ${t("endpoint.unknownAllowedModel")}` : model}
                              >
                                <ProviderIcon
                                  providerId={isCombo ? "combo" : providerId || modelName}
                                  size={13}
                                  className="shrink-0"
                                />
                                <span
                                  className={`min-w-0 truncate font-mono font-medium ${
                                    isUnknown ? "text-amber-700 dark:text-amber-300" : "text-text-main"
                                  }`}
                                >
                                  {label}
                                </span>
                                {isUnknown && (
                                  <span className="material-symbols-outlined text-[11px] text-amber-500 shrink-0">
                                    help
                                  </span>
                                )}
                              </span>
                            );
                          })}
                          {!modelsExpanded && hiddenModelCount > 0 && (
                            <button
                              type="button"
                              onClick={() => toggleModelVisibility(vk.id)}
                              className="inline-flex items-center rounded-md border border-dashed border-border px-2 py-1 text-[11px] font-semibold text-primary hover:border-primary/50 hover:bg-primary/5 transition-colors cursor-pointer"
                            >
                              {t("endpoint.moreModels", { count: hiddenModelCount })}
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  )}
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
        {confirmEmptyAllowlist && formRestricted && (
          <div className="mb-3 flex items-start gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
            <span className="material-symbols-outlined text-[16px] shrink-0">warning</span>
            <span className="min-w-0 break-words">{t("endpoint.restrictedEmpty")}</span>
          </div>
        )}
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
            allowUtilityEndpoints={formAllowUtilityEndpoints}
            allowedModels={formAllowedModels}
            unknownModels={
              formRestricted
                ? unknownModelValues(formAllowedModels, knownModelIndex)
                : []
            }
            providers={providers}
            combos={combos}
            onChange={(next) => {
              setFormRestricted(next.restricted);
              setFormAllowUtilityEndpoints(next.allowUtilityEndpoints);
              setFormAllowedModels(next.allowedModels);
              // Editing the allowlist invalidates the "save it anyway" confirm.
              setConfirmEmptyAllowlist(false);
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
        message={`${t("endpoint.deleteKeyMsg")} Revocation takes effect immediately on this edge node (and within a few seconds across all regions).`}
        confirmText={t("common.delete")}
        cancelText={t("common.cancel")}
        loading={deleting}
      />
    </div>
  );
}
