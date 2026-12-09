import { useEffect, useMemo, useState } from "react";
import {
  apiFetch,
  type AdminConfigResponse,
  type ComboConfig,
  type ComboTarget,
  type ModelTestResult,
} from "@web/lib/api";
import { useI18n } from "@web/i18n";
import { useToast } from "@web/lib/toast";
import { comboIssuesFor, comboProviderChoices } from "@web/lib/comboValidation";
import {
  assignTargetIds,
  moveItem,
  newTargetId,
  targetKey,
  toPersistedTargets,
  type DraftComboTarget,
} from "@web/lib/comboTargets";
import Card from "@web/components/ui/Card";
import Button from "@web/components/ui/Button";
import Input from "@web/components/ui/Input";
import Select from "@web/components/ui/Select";
import Badge from "@web/components/ui/Badge";
import ErrorDetail from "@web/components/ui/ErrorDetail";
import Toggle from "@web/components/ui/Toggle";
import Modal, { ConfirmModal } from "@web/components/ui/Modal";
import ProviderIcon from "@web/components/ui/ProviderIcon";

const STRATEGY_OPTIONS = [
  { value: "priority", label: "Priority (Ordered Fallback)" },
  { value: "round-robin", label: "Round Robin" },
  { value: "p2c", label: "Power of Two Choices (P2C)" },
  { value: "lowest-cost", label: "Lowest Cost" },
  { value: "random", label: "Random" },
  { value: "auto-combo", label: "Auto (latency-aware: lowest TTFT first)" },
];

export default function CombosPage() {
  const { t } = useI18n();
  const { notify } = useToast();

  const [combos, setCombos] = useState<ComboConfig[]>([]);
  const [providers, setProviders] = useState<AdminConfigResponse["providers"]>([]);
  const [allProviders, setAllProviders] = useState<AdminConfigResponse["providers"]>([]);
  const [loading, setLoading] = useState(true);

  // Create / Edit modal
  const [modalOpen, setModalOpen] = useState(false);
  const [editingCombo, setEditingCombo] = useState<ComboConfig | null>(null);
  const [formName, setFormName] = useState("");
  const [formDesc, setFormDesc] = useState("");
  const [formStrategy, setFormStrategy] = useState<ComboConfig["strategy"]>("priority");
  const [formEnabled, setFormEnabled] = useState(true);
  const [formTargets, setFormTargets] = useState<DraftComboTarget[]>([]);
  const [addProvider, setAddProvider] = useState("");
  const [addModel, setAddModel] = useState("");
  const [saving, setSaving] = useState(false);
  /**
   * P2-17: steps that cannot work are warned about inline in the modal. Saving
   * with such steps is still allowed (warn, not block), but only after the
   * admin explicitly confirms the warning shown in the modal.
   */
  const [issuesConfirmed, setIssuesConfirmed] = useState(false);

  // Test results per combo
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, ModelTestResult[]>>({});

  // Delete confirm
  const [deleteTarget, setDeleteTarget] = useState<ComboConfig | null>(null);
  const [deleting, setDeleting] = useState(false);

  const loadData = async () => {
    // P2-18: fetch both endpoints independently — one failing must not throw
    // away the other's result (an empty combo list looked like "no combos").
    const [combosRes, cfgRes] = await Promise.allSettled([
      apiFetch<{ combos: ComboConfig[] }>("/api/admin/combos"),
      apiFetch<AdminConfigResponse>("/api/admin/config"),
    ]);
    if (combosRes.status === "fulfilled") setCombos(combosRes.value.combos || []);
    else notify("error", combosRes.reason?.message || "Failed to load combos");

    if (cfgRes.status === "fulfilled") {
      const all = cfgRes.value.providers || [];
      // P1-14: the target model field is free text, so any provider with a
      // usable credential can be added — even one with no catalogued models.
      const usable = comboProviderChoices(all);
      setProviders(usable);
      setAllProviders(all);
      if (!addProvider && usable.length) {
        setAddProvider(usable[0].id);
        setAddModel(usable[0].models?.[0] || "");
      }
    } else {
      notify("error", cfgRes.reason?.message || "Failed to load providers");
    }
    setLoading(false);
  };

  useEffect(() => {
    loadData();
  }, []);

  /**
   * Steps that will fail: dead provider, a model missing from its list, or a
   * provider with no known models (unverified — P1-15).
   */
  const targetIssues = useMemo(() => {
    return (targets: ComboTarget[]) => comboIssuesFor(allProviders, targets);
  }, [allProviders]);

  /**
   * P2-17: the issues of the current draft, computed once per render so the
   * inline warning and the save gate agree.
   */
  const formIssues = useMemo(
    () =>
      formTargets
        .map((target, idx) => ({ target, issue: targetIssues(formTargets)[idx] }))
        .filter(({ issue }) => issue?.dead || issue?.unknownModel || issue?.unverifiable),
    [formTargets, targetIssues]
  );

  const selectedProviderModels = useMemo(() => {
    const p =
      providers.find((item) => item.id === addProvider) ||
      allProviders.find((item) => item.id === addProvider);
    // Only offer enabled models; disabled ones are managed on the provider page.
    return p?.models || [];
  }, [providers, allProviders, addProvider]);

  const openCreate = () => {
    setEditingCombo(null);
    setFormName("");
    setFormDesc("");
    setFormStrategy("priority");
    setFormEnabled(true);
    setFormTargets([]);
    setIssuesConfirmed(false);
    setModalOpen(true);
  };

  const openEdit = (combo: ComboConfig) => {
    setEditingCombo(combo);
    setFormName(combo.id);
    setFormDesc(combo.description || "");
    setFormStrategy(combo.strategy || "priority");
    setFormEnabled(combo.enabled !== false);
    // Older saved combos have no row ids; assign them on load so the list keys
    // stay stable across reorders.
    setFormTargets(assignTargetIds([...(combo.targets || [])]));
    setIssuesConfirmed(false);
    setModalOpen(true);
  };

  const handleAddTarget = () => {
    if (!addProvider.trim() || !addModel.trim()) return;
    const exists = formTargets.some(
      (t) => t.provider === addProvider.trim() && t.model === addModel.trim()
    );
    if (exists) return;
    setFormTargets((prev) => [
      ...prev,
      {
        provider: addProvider.trim(),
        model: addModel.trim(),
        priority: prev.length + 1,
        uiId: newTargetId(),
      },
    ]);
    setIssuesConfirmed(false);
  };

  const moveTarget = (idx: number, dir: -1 | 1) => {
    setFormTargets((prev) =>
      moveItem(prev, idx, dir).map((item, i) => ({ ...item, priority: i + 1 }))
    );
    setIssuesConfirmed(false);
  };

  const removeTarget = (idx: number) => {
    setFormTargets((prev) =>
      prev.filter((_, i) => i !== idx).map((item, i) => ({ ...item, priority: i + 1 }))
    );
    setIssuesConfirmed(false);
  };

  const handleSaveCombo = async () => {
    if (!formName.trim()) return;
    // P2-13: a combo with no steps can never serve a request.
    if (formTargets.length === 0) return;
    // P2-17: warn (do not block) about steps that cannot work — but only after
    // the admin explicitly confirmed the inline warning in the modal.
    if (formIssues.length > 0 && !issuesConfirmed) {
      setIssuesConfirmed(false);
      const el = typeof document !== "undefined" ? document.getElementById("combo-step-warning") : null;
      el?.scrollIntoView?.({ block: "nearest" });
      return;
    }
    setSaving(true);
    // P0-1: creating a combo whose name turns into an existing id replaced it
    // silently. Confirm before overwriting; a 409 from the server is the
    // backstop for a name that only collides after slugification.
    let overwrite = false;
    if (!editingCombo) {
      const existing = combos.find(
        (c) => c.name.toLowerCase() === formName.trim().toLowerCase(),
      );
      if (existing) {
        const ok = typeof window === "undefined" ? false : window.confirm(t("combos.overwriteConfirm", { name: existing.name }));
        if (!ok) {
          setSaving(false);
          return;
        }
        overwrite = true;
      }
    }
    const payload = {
      id: editingCombo ? editingCombo.id : formName.trim(),
      name: editingCombo ? editingCombo.name : formName.trim(),
      description: formDesc.trim(),
      strategy: formStrategy,
      enabled: formEnabled,
      targets: toPersistedTargets(formTargets),
      ...(overwrite ? { overwrite: true } : {}),
    };
    try {
      try {
        await apiFetch("/api/admin/combos", {
          method: "POST",
          body: JSON.stringify(payload),
        });
      } catch (err: any) {
        // 409 = the slug collided with a different existing combo (e.g. "My
        // Combo" vs "my-combo"): ask once, then retry with overwrite.
        if (err?.status === 409 && !overwrite) {
          const ok = typeof window === "undefined" ? false : window.confirm(t("combos.overwriteConfirm", { name: formName.trim() }));
          if (!ok) throw err;
          await apiFetch("/api/admin/combos", {
            method: "POST",
            body: JSON.stringify({ ...payload, overwrite: true }),
          });
        } else {
          throw err;
        }
      }
      notify("success", editingCombo ? "Combo updated" : "Combo created");
      setModalOpen(false);
      await loadData();
    } catch (err: any) {
      notify("error", err.message || "Failed to save combo");
    } finally {
      setSaving(false);
    }
  };

  const handleToggleCombo = async (combo: ComboConfig, enabled: boolean) => {
    try {
      await apiFetch("/api/admin/combos", {
        method: "POST",
        // A toggle is an update of an existing combo: never 409 it.
        body: JSON.stringify({ ...combo, enabled, overwrite: true }),
      });
      setCombos((prev) => prev.map((c) => (c.id === combo.id ? { ...c, enabled } : c)));
    } catch (err: any) {
      notify("error", err.message || "Failed to toggle combo");
    }
  };

  const handleTestCombo = async (combo: ComboConfig) => {
    setTestingId(combo.id);
    try {
      const res = await apiFetch<{ results: ModelTestResult[] }>("/api/admin/combos/test", {
        method: "POST",
        body: JSON.stringify({ comboId: combo.id, targets: combo.targets || [] }),
      });
      setTestResults((prev) => ({ ...prev, [combo.id]: res.results || [] }));
      const okCount = (res.results || []).filter((r) => r.success).length;
      notify("info", `${combo.id}: ${okCount}/${res.results?.length || 0} targets healthy`);
    } catch (err: any) {
      notify("error", err.message || "Combo test failed");
    } finally {
      setTestingId(null);
    }
  };

  const handleDeleteCombo = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await apiFetch(`/api/admin/combos/${encodeURIComponent(deleteTarget.id)}`, {
        method: "DELETE",
      });
      setDeleteTarget(null);
      notify("success", "Combo deleted");
      await loadData();
    } catch (err: any) {
      notify("error", err.message || "Failed to delete combo");
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="flex flex-col gap-6">
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm text-text-muted">
          Use any combo ID as the <code className="font-mono text-text-main">model</code> parameter in{" "}
          <code className="font-mono text-text-main">/v1/chat/completions</code>.
        </p>
        <Button size="sm" icon="add" onClick={openCreate}>
          {t("combos.create")}
        </Button>
      </div>

      {loading ? (
        <div className="py-12 text-center text-sm text-text-muted">{t("common.loading")}</div>
      ) : combos.length === 0 ? (
        <Card padding="lg">
          <div className="text-center py-10 flex flex-col items-center gap-3">
            <span className="material-symbols-outlined text-[48px] text-text-muted opacity-30">
              route
            </span>
            <h3 className="text-base font-semibold text-text-main">{t("combos.emptyTitle")}</h3>
            <p className="text-xs text-text-muted max-w-md">{t("combos.empty")}</p>
            <Button size="sm" icon="add" onClick={openCreate}>
              {t("combos.create")}
            </Button>
          </div>
        </Card>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {combos.map((combo) => {
            const results = testResults[combo.id];
            return (
              <Card key={combo.id} padding="sm" className="flex flex-col gap-4">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <code className="text-sm font-bold font-mono text-text-main">{combo.id}</code>
                      <Badge variant="primary" size="sm">
                        {combo.strategy || "priority"}
                      </Badge>
                      <Badge variant={combo.enabled ? "success" : "default"} size="sm" dot>
                        {combo.enabled ? t("common.active") : t("common.inactive")}
                      </Badge>
                    </div>
                    {combo.description && (
                      <p className="text-xs text-text-muted mt-1">{combo.description}</p>
                    )}
                  </div>
                  <Toggle
                    size="sm"
                    checked={combo.enabled}
                    onChange={(val) => handleToggleCombo(combo, val)}
                  />
                </div>

                <div className="flex flex-col gap-1.5">
                  {(combo.targets || []).length === 0 ? (
                    <p className="text-xs text-text-muted italic">No targets configured.</p>
                  ) : (
                    (combo.targets || []).map((target, idx) => {
                      const tr = results?.find(
                        (r) => r.provider === target.provider && r.model === target.model
                      );
                      const issue = targetIssues(combo.targets || [])[idx];
                      const issueText = issue?.dead
                        ? t("combos.deadStep")
                        : issue?.unknownModel
                          ? t("combos.unknownModelStep")
                          : issue?.unverifiable
                            ? t("combos.unverifiedModelStep")
                            : "";
                      return (
                        <div
                          key={targetKey(target, idx)}
                          className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-bg border border-border-subtle"
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <span className="text-[11px] font-mono text-text-muted w-4 text-center">
                              {idx + 1}
                            </span>
                            <ProviderIcon providerId={target.provider} size={20} />
                            <span className="text-xs font-mono text-text-main truncate">
                              {target.provider}/{target.model}
                            </span>
                            {issueText && (
                              <span
                                title={issueText}
                                className="material-symbols-outlined text-[14px] text-amber-500 shrink-0"
                              >
                                warning
                              </span>
                            )}
                          </div>
                          {tr && (
                            <Badge variant={tr.success ? "success" : "error"} size="sm">
                              {tr.success ? `${tr.latency_ms}ms` : `${tr.status} ${tr.classification}`}
                            </Badge>
                          )}
                          {tr && !tr.success && (
                            <div className="mt-1.5 w-full">
                              <ErrorDetail
                                compact
                                value={{
                                  status: tr.status,
                                  classification: tr.classification,
                                  retryable: tr.retryable,
                                  message: tr.error,
                                  upstream: tr.upstream,
                                  at: tr.testedAt,
                                }}
                              />
                            </div>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>

                {combo.enabled !== false &&
                  (() => {
                    const issues = targetIssues(combo.targets || []);
                    const deadCount = issues.filter((i) => i.dead).length;
                    const unknownCount = issues.filter((i) => i.unknownModel).length;
                    const unverifiedCount = issues.filter((i) => i.unverifiable).length;
                    if (deadCount === 0 && unknownCount === 0 && unverifiedCount === 0) return null;
                    return (
                      <div className="flex items-start gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-600 dark:text-amber-400">
                        <span className="material-symbols-outlined text-[14px] shrink-0">warning</span>
                        <span>
                          {[
                            deadCount > 0 ? `${deadCount} × ${t("combos.deadStep")}` : "",
                            unknownCount > 0 ? `${unknownCount} × ${t("combos.unknownModelStep")}` : "",
                            unverifiedCount > 0
                              ? `${unverifiedCount} × ${t("combos.unverifiedModelStep")}`
                              : "",
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </span>
                      </div>
                    );
                  })()}

                <div className="flex items-center justify-between pt-2 border-t border-border-subtle">
                  <Button
                    size="xs"
                    variant="secondary"
                    icon="play_arrow"
                    loading={testingId === combo.id}
                    onClick={() => handleTestCombo(combo)}
                  >
                    {t("combos.testCombo")}
                  </Button>
                  <div className="flex items-center gap-1.5">
                    <Button size="xs" variant="ghost" icon="edit" onClick={() => openEdit(combo)}>
                      {t("common.edit")}
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      icon="delete"
                      className="text-red-500"
                      onClick={() => setDeleteTarget(combo)}
                    >
                      {t("common.delete")}
                    </Button>
                  </div>
                </div>
              </Card>
            );
          })}
        </div>
      )}

      {/* Create / Edit Combo Modal */}
      <Modal
        isOpen={modalOpen}
        onClose={() => setModalOpen(false)}
        title={editingCombo ? t("combos.edit") : t("combos.create")}
        size="lg"
        footer={
          <>
            <Button variant="ghost" onClick={() => setModalOpen(false)}>
              {t("common.cancel")}
            </Button>
            <Button
              onClick={handleSaveCombo}
              loading={saving}
              disabled={!formName.trim() || formTargets.length === 0 || (formIssues.length > 0 && !issuesConfirmed)}
            >
              {formIssues.length > 0 && issuesConfirmed
                ? t("combos.saveAnyway")
                : t("common.save")}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Input
              label={t("combos.name")}
              placeholder="my-smart-combo"
              value={formName}
              disabled={Boolean(editingCombo)}
              onChange={(e) => setFormName(e.target.value)}
            />
            <Select
              label={t("combos.strategy")}
              // P2-19: a strategy saved by an older build (or forged) is shown
              // as its own option instead of an empty field.
              options={
                STRATEGY_OPTIONS.some((o) => o.value === formStrategy)
                  ? STRATEGY_OPTIONS
                  : [...STRATEGY_OPTIONS, { value: formStrategy, label: formStrategy }]
              }
              value={formStrategy}
              onChange={(e) => setFormStrategy(e.target.value as ComboConfig["strategy"])}
            />
          </div>

          <Input
            label={t("combos.description")}
            placeholder="Optional description..."
            value={formDesc}
            onChange={(e) => setFormDesc(e.target.value)}
          />

          <Toggle size="sm" checked={formEnabled} onChange={setFormEnabled} label={t("common.enabled")} />

          <div className="border-t border-border-subtle pt-3 flex flex-col gap-2.5">
            <label className="text-sm font-medium text-text-main">{t("combos.targets")}</label>
            {formTargets.length === 0 && (
              <p className="text-[11px] text-amber-600 dark:text-amber-400">
                {t("combos.noTargetsWarning")}
              </p>
            )}

            {formTargets.length > 0 && (
              <div className="flex flex-col gap-1.5 max-h-52 overflow-y-auto custom-scrollbar">
                {formTargets.map((target, idx) => {
                  const issue = targetIssues(formTargets)[idx];
                  const issueText = issue?.dead
                    ? t("combos.deadStep")
                    : issue?.unknownModel
                      ? t("combos.unknownModelStep")
                      : issue?.unverifiable
                        ? t("combos.unverifiedModelStep")
                        : "";
                  return (
                  <div
                    key={targetKey(target, idx)}
                    className={`flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-surface-2 ${issueText ? "ring-1 ring-amber-500/40" : ""}`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="text-xs font-mono text-text-muted w-4">{idx + 1}</span>
                      <ProviderIcon providerId={target.provider} size={18} />
                      <span className="text-xs font-mono text-text-main truncate">
                        {target.provider}/{target.model}
                      </span>
                      {issueText && (
                        <span className="text-[10px] text-amber-600 dark:text-amber-400 truncate" title={issueText}>
                          {issueText}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        disabled={idx === 0}
                        onClick={() => moveTarget(idx, -1)}
                        className="p-1 rounded text-text-muted hover:text-text-main disabled:opacity-30"
                      >
                        <span className="material-symbols-outlined text-[14px]">arrow_upward</span>
                      </button>
                      <button
                        type="button"
                        disabled={idx === formTargets.length - 1}
                        onClick={() => moveTarget(idx, 1)}
                        className="p-1 rounded text-text-muted hover:text-text-main disabled:opacity-30"
                      >
                        <span className="material-symbols-outlined text-[14px]">arrow_downward</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => removeTarget(idx)}
                        className="p-1 rounded text-text-muted hover:text-red-500"
                      >
                        <span className="material-symbols-outlined text-[14px]">close</span>
                      </button>
                    </div>
                  </div>
                  );
                })}
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-[1fr_1.4fr_auto] gap-2 items-end pt-1">
              <Select
                label="Provider"
                options={providers.map((p) => ({ value: p.id, label: p.name }))}
                value={addProvider}
                onChange={(e) => {
                  const nextId = e.target.value;
                  setAddProvider(nextId);
                  const nextProv =
                    providers.find((p) => p.id === nextId) ||
                    allProviders.find((p) => p.id === nextId);
                  setAddModel(nextProv?.models?.[0] || "");
                }}
              />
              <div className="flex flex-col gap-1.5">
                <label className="text-sm font-medium text-text-main">Model</label>
                <input
                  list="combo-model-suggestions"
                  value={addModel}
                  onChange={(e) => setAddModel(e.target.value)}
                  placeholder="model-id"
                  className="w-full py-2.5 px-3 text-sm font-mono text-text-main bg-surface-2 rounded-[10px] border border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                />
                <datalist id="combo-model-suggestions">
                  {selectedProviderModels.map((m) => (
                    <option key={m} value={m} />
                  ))}
                </datalist>
              </div>
              <Button size="md" icon="add" onClick={handleAddTarget} disabled={!addProvider || !addModel.trim()}>
                {t("combos.addTarget")}
              </Button>
            </div>

            {/* P2-17: dead / unverified steps are shown inline and must be
                explicitly acknowledged before saving (warn, not block). */}
            {formIssues.length > 0 && (
              <div
                id="combo-step-warning"
                role="alert"
                className="rounded-lg border border-amber-500/50 bg-amber-500/10 p-3 text-xs text-amber-600 dark:text-amber-400 flex flex-col gap-2"
              >
                <div className="flex items-start gap-2">
                  <span className="material-symbols-outlined text-[16px] shrink-0">warning</span>
                  <span className="font-medium">{t("combos.saveWarningTitle")}</span>
                </div>
                <ul className="flex flex-col gap-1 pl-6 list-disc">
                  {formIssues.map(({ target, issue }, idx) => (
                    <li key={`${targetKey(target, idx)}-warn`} className="font-mono break-all">
                      #{target.priority ?? idx + 1} {target.provider}/{target.model} —{" "}
                      {issue?.dead
                        ? t("combos.deadStep")
                        : issue?.unverifiable
                          ? t("combos.unverifiedModelStep")
                          : t("combos.unknownModelStep")}
                    </li>
                  ))}
                </ul>
                <div className="flex items-center justify-between gap-2 pt-1">
                  <p className="text-[11px] text-text-muted">{t("combos.saveWarningConfirmHint")}</p>
                  <label className="inline-flex items-center gap-1.5 cursor-pointer select-none shrink-0">
                    <input
                      type="checkbox"
                      checked={issuesConfirmed}
                      onChange={(e) => setIssuesConfirmed(e.target.checked)}
                    />
                    <span className="font-medium">{t("combos.saveWarningConfirm")}</span>
                  </label>
                </div>
              </div>
            )}
          </div>
        </div>
      </Modal>

      <ConfirmModal
        isOpen={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        onConfirm={handleDeleteCombo}
        title={t("combos.deleteTitle")}
        message={t("combos.deleteMsg", { name: deleteTarget?.id || "" })}
        confirmText={t("common.delete")}
        cancelText={t("common.cancel")}
        loading={deleting}
      />
    </div>
  );
}
