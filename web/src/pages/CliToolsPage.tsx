import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiFetch, type AdminConfigResponse, type ComboConfig, type ApiKeyItem } from "@web/lib/api";
import { useI18n } from "@web/i18n";
import { useToast } from "@web/lib/toast";
import {
  hasConcreteModel,
  isKeyRestricted,
  keyOptionLabel,
  keepValidModels,
  listCliModelOptions,
  restrictedModelOptionsWithKnown,
  type CliModelOption,
} from "@web/lib/cliModels";
import Card from "@web/components/ui/Card";
import Button from "@web/components/ui/Button";
import Select from "@web/components/ui/Select";
import Badge from "@web/components/ui/Badge";
import Modal from "@web/components/ui/Modal";
import ProviderIcon from "@web/components/ui/ProviderIcon";
import ModelSelectModal, { type SelectableModelItem } from "@web/components/endpoint/ModelSelectModal";

interface CliToolDef {
  id: string;
  iconId: string;
  name: string;
  description: string;
  protocol: "openai" | "anthropic";
  configPath: string;
  /**
   * Builds the config for the selected models (selection order). Every tool gets
   * the whole list; a tool whose config has a single model slot uses the first
   * and the page tells the user when more were selected.
   */
  buildSnippet: (opts: { baseUrl: string; rootUrl: string; apiKey: string; models: string[] }) => string;
}

/** Tools whose config holds exactly one model (`model = "…"`). */
const SINGLE_MODEL_TOOLS = new Set(["codex", "deepseek-tui"]);

/** clef-omni is called through POST /v1/decisions, not the chat endpoint. */
const DECIDE_MODEL = "@cf/cloudflare/clef-omni";
const DECIDE_BODY_SAMPLE = `{
  "model": "@cf/cloudflare/clef-omni",
  "state": "...",
  "questions": {
    "q1": { "type": "noul", "instructions": "..." }
  }
}`;

/** runnable curl for the decision endpoint (key + gateway root URL). */
function buildDecideCurl(apiKey: string, rootUrl: string): string {
  return `curl -sS ${rootUrl}/v1/decisions \\
  -H "Authorization: Bearer ${apiKey}" \\
  -H "Content-Type: application/json" \\
  -d '${DECIDE_BODY_SAMPLE.replace(/\n\s*/g, " ")}'`;
}

const CLI_TOOLS: CliToolDef[] = [
  {
    id: "opencode",
    iconId: "opencode",
    name: "OpenCode",
    description: "OpenCode AI terminal coding agent",
    protocol: "openai",
    configPath: "~/.config/opencode/opencode.json",
    buildSnippet: ({ baseUrl, apiKey, models }) => {
      // Every selected model becomes an entry in the provider's model dict; the
      // default `model` is the first one in selection order.
      const modelsDict = Object.fromEntries(models.map((m) => [m, { name: m }]));
      return JSON.stringify(
        {
          $schema: "https://opencode.ai/config.json",
          provider: {
            edgerouter: {
              npm: "@ai-sdk/openai-compatible",
              name: "EdgeRouter",
              options: {
                baseURL: baseUrl,
                apiKey,
              },
              models: modelsDict,
            },
          },
          model: `edgerouter/${models[0]}`,
        },
        null,
        2
      );
    },
  },
  {
    id: "claude",
    iconId: "claude",
    name: "Claude Code",
    description: "Anthropic Claude Code CLI via native /v1/messages",
    protocol: "anthropic",
    configPath: "~/.claude/settings.json",
    buildSnippet: ({ rootUrl, apiKey, models }) => {
      // Four singular model slots, filled in selection order. Missing slots
      // repeat the first model so the CLI never sees an empty tier; extras
      // beyond four cannot be expressed here (the page warns about them).
      const pick = (index: number) => models[index] ?? models[0];
      return JSON.stringify(
        {
          env: {
            ANTHROPIC_BASE_URL: rootUrl,
            ANTHROPIC_AUTH_TOKEN: apiKey,
            ANTHROPIC_MODEL: pick(0),
            ANTHROPIC_DEFAULT_OPUS_MODEL: pick(0),
            ANTHROPIC_DEFAULT_SONNET_MODEL: pick(1),
            ANTHROPIC_DEFAULT_HAIKU_MODEL: pick(2),
          },
        },
        null,
        2
      );
    },
  },
  {
    id: "deepseek-tui",
    iconId: "deepseek",
    name: "DeepSeek TUI",
    description: "DeepSeek terminal coding agent (OpenAI-compatible)",
    protocol: "openai",
    configPath: "~/.deepseek/config.toml",
    buildSnippet: ({ baseUrl, apiKey, models }) =>
      `provider = "openai"
base_url = "${baseUrl}"
api_key = "${apiKey}"
model = "${models[0]}"`,
  },
  {
    id: "codex",
    iconId: "codex",
    name: "OpenAI Codex CLI",
    description: "OpenAI Codex CLI / App via the OpenAI-compatible provider",
    protocol: "openai",
    configPath: "~/.codex/config.toml",
    buildSnippet: ({ baseUrl, apiKey, models }) =>
      `model = "${models[0]}"
model_provider = "edgerouter"

[model_providers.edgerouter]
name = "EdgeRouter"
base_url = "${baseUrl}"
env_key = "EDGEROUTER_API_KEY"
wire_api = "responses"

# Export in your shell:
# export EDGEROUTER_API_KEY="${apiKey}"`,
  },
];

export default function CliToolsPage() {
  const { t } = useI18n();
  const { notify } = useToast();
  const origin = typeof window !== "undefined" ? window.location.origin : "";

  const [keyItems, setKeyItems] = useState<ApiKeyItem[]>([]);
  const [combos, setCombos] = useState<ComboConfig[]>([]);
  const [providers, setProviders] = useState<AdminConfigResponse["providers"]>([]);

  const [selectedTool, setSelectedTool] = useState<CliToolDef | null>(null);
  /** Selected virtual key id (only existing API keys are selectable). */
  const [selectedKeyId, setSelectedKeyId] = useState("");
  // Selection ORDER matters (Claude/Codex map it positionally).
  const [selectedModels, setSelectedModels] = useState<string[]>([]);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  /** The key/model pickers are empty until this succeeds: show why. */
  const [dataError, setDataError] = useState<string | null>(null);
  const [dataLoading, setDataLoading] = useState(true);

  const loadData = useCallback(async () => {
    setDataError(null);
    try {
      const [vkRes, comboRes, cfgRes] = await Promise.all([
        apiFetch<{ keys: ApiKeyItem[] }>("/api/admin/virtual-keys"),
        apiFetch<{ combos: ComboConfig[] }>("/api/admin/combos"),
        apiFetch<AdminConfigResponse>("/api/admin/config"),
      ]);
      const loadedKeys = vkRes.keys || [];
      setKeyItems(loadedKeys);
      setSelectedKeyId((cur) =>
        cur && loadedKeys.some((k) => k.id === cur) ? cur : loadedKeys[0]?.id || ""
      );
      setCombos(comboRes.combos || []);
      setProviders(cfgRes.providers || []);
    } catch (err) {
      // Swallowing this used to leave the dropdowns silently empty.
      setDataError(err instanceof Error ? err.message : String(err));
    } finally {
      setDataLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const selectedKey = useMemo(
    () => keyItems.find((k) => k.id === selectedKeyId) || null,
    [keyItems, selectedKeyId]
  );
  const keyRestricted = isKeyRestricted(selectedKey);

  // Providers & combos filtered to what the currently selected API key allows.
  // A wildcard allowlist entry (`provider/*`) expands to all concrete models of
  // that provider so the user never ends up with a broken `provider/*` in CLI config.
  const pickerProviders = useMemo(() => {
    if (!keyRestricted) return providers;
    const allowed = new Set((selectedKey?.allowedModels || []).map((m) => m.trim().toLowerCase()));
    return providers
      .map((p) => {
        const pid = p.id.toLowerCase();
        const hasWildcard = allowed.has(`${pid}/*`) || allowed.has("*");
        const models = (p.models || []).filter((m) => {
          if (hasWildcard) return true;
          const bare = m.startsWith(`${p.id}/`) ? m.slice(p.id.length + 1) : m;
          return allowed.has(`${pid}/${bare.toLowerCase()}`) || allowed.has(bare.toLowerCase());
        });
        return { ...p, models };
      })
      .filter((p) => (p.models || []).length > 0);
  }, [keyRestricted, selectedKey, providers]);

  const pickerCombos = useMemo(() => {
    if (!keyRestricted) return combos;
    const allowed = new Set((selectedKey?.allowedModels || []).map((m) => m.trim().toLowerCase()));
    return combos.filter((c) => allowed.has(c.id.toLowerCase()));
  }, [keyRestricted, selectedKey, combos]);

  const modelOptions = useMemo<CliModelOption[]>(
    () => listCliModelOptions(pickerProviders, pickerCombos),
    [pickerProviders, pickerCombos]
  );

  // P2-12: flag stale/unknown entries on a restricted key's allowlist.
  const restrictedOptions = useMemo(
    () => (keyRestricted ? restrictedModelOptionsWithKnown(selectedKey, providers, combos) : []),
    [keyRestricted, selectedKey, providers, combos]
  );
  const unknownOptions = useMemo(
    () => restrictedOptions.filter((o) => o.unknown),
    [restrictedOptions]
  );

  const catalogueKey = `${keyItems.length}:${combos.length}:${providers.length}`;
  const modelOptionsRef = useRef(modelOptions);
  modelOptionsRef.current = modelOptions;
  useEffect(() => {
    setSelectedModels((current) => keepValidModels(modelOptionsRef.current, current));
  }, [selectedKeyId, keyRestricted, catalogueKey]);

  const keyValue = selectedKey ? selectedKey.id : "";
  const noApiKeys = !dataLoading && keyItems.length === 0;

  /** P2-7: with no concrete model there is nothing a snippet could call. */
  const noUsableModel = modelOptions.length === 0 || !hasConcreteModel(modelOptions);
  const selectedUnknown = selectedModels.some((v) => unknownOptions.some((o) => o.value === v));

  const usableModels = useMemo(
    () =>
      selectedModels
        .map((v) => modelOptions.find((o) => o.value === v))
        .filter((o): o is CliModelOption => Boolean(o) && !o!.unknown && !o!.wildcard)
        .map((o) => o.value),
    [selectedModels, modelOptions]
  );

  const snippet = useMemo(() => {
    if (!selectedTool || !selectedKey || noUsableModel || selectedUnknown || usableModels.length === 0) return "";
    return selectedTool.buildSnippet({
      baseUrl: `${origin}/v1`,
      rootUrl: origin,
      apiKey: keyValue,
      models: usableModels,
    });
  }, [selectedTool, selectedKey, origin, keyValue, usableModels, noUsableModel]);

  /** Models the current tool's config cannot hold (beyond its model slots). */
  const droppedNote = useMemo(() => {
    if (!selectedTool || usableModels.length === 0) return "";
    const slots = SINGLE_MODEL_TOOLS.has(selectedTool.id) ? 1 : selectedTool.id === "claude" ? 4 : Infinity;
    if (usableModels.length <= slots) return "";
    const dropped = usableModels.slice(slots);
    return `This tool's config has ${slots === 1 ? "a single model slot" : `${slots} model slots`}: only ${usableModels
      .slice(0, slots)
      .join(", ")} ${slots === 1 ? "is" : "are"} written. Not included: ${dropped.join(", ")}.`;
  }, [selectedTool, usableModels]);

  /** A combo tick adds all of its target models (and vice versa). */
  const handleToggleCombo = (comboId: string, nextSelected: boolean) => {
    const combo = pickerCombos.find((c) => c.id === comboId);
    const targets = (combo?.targets || [])
      .map((target) => `${target.provider}/${target.model}`)
      .filter((value) => modelOptions.some((o) => o.value === value && !o.unknown));
    setSelectedModels((current) => {
      if (!nextSelected) {
        return current.filter((v) => v !== comboId && !targets.includes(v));
      }
      const next = [...current];
      if (!next.includes(comboId)) next.push(comboId);
      for (const target of targets) if (!next.includes(target)) next.push(target);
      return next;
    });
  };

  const handlePickerSelect = (item: SelectableModelItem) => {
    if (pickerCombos.some((c) => c.id === item.value)) {
      handleToggleCombo(item.value, true);
      return;
    }
    setSelectedModels((cur) => (cur.includes(item.value) ? cur : [...cur, item.value]));
  };

  const handlePickerDeselect = (item: SelectableModelItem) => {
    if (pickerCombos.some((c) => c.id === item.value)) {
      handleToggleCombo(item.value, false);
      return;
    }
    setSelectedModels((cur) => cur.filter((v) => v !== item.value));
  };

  const handlePickerSelectBatch = (items: SelectableModelItem[]) => {
    setSelectedModels((cur) => {
      const next = [...cur];
      for (const item of items) {
        if (!next.includes(item.value)) next.push(item.value);
      }
      return next;
    });
  };

  const handlePickerDeselectBatch = (items: SelectableModelItem[]) => {
    const remove = new Set(items.map((i) => i.value));
    setSelectedModels((cur) => cur.filter((v) => !remove.has(v)));
  };

  // Decision endpoint (POST /v1/decisions): not a chat model, so it has its own
  // snippet rather than an entry in the model picker.
  const decideAllowed = useMemo(() => {
    if (!keyRestricted) return true;
    const allowed = selectedKey?.allowedModels || [];
    // Same forms `validateDecisionRequest` accepts server-side.
    return allowed.some((entry) => {
      const value = (entry || "").trim().toLowerCase();
      return value === DECIDE_MODEL || value === "clef-omni";
    });
  }, [keyRestricted, selectedKey]);
  const decideCurl = useMemo(
    () => buildDecideCurl(keyValue || "<YOUR_API_KEY>", origin),
    [keyValue, origin]
  );

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(snippet);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      notify("warning", "Clipboard access blocked");
    }
  };

  const keyOptions = keyItems.map((k) => ({ value: k.id, label: keyOptionLabel(k) }));

  return (
    <div className="flex flex-col gap-6">
      {dataError && (
        <div className="flex flex-col items-start gap-2 rounded-xl border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs">
          <p className="text-red-600 dark:text-red-400">
            Could not load keys/models: {dataError}
          </p>
          <button
            type="button"
            onClick={() => {
              setDataLoading(true);
              void loadData();
            }}
            className="rounded-lg border border-border-subtle px-2 py-1 text-text-main cursor-pointer"
          >
            {t("common.retry")}
          </button>
        </div>
      )}
      {dataLoading && !dataError && (
        <p className="text-xs text-text-muted">{t("common.loading")}</p>
      )}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
        {CLI_TOOLS.map((tool) => (
          <Card
            key={tool.id}
            hover
            padding="sm"
            onClick={() => setSelectedTool(tool)}
            className="flex flex-col justify-between gap-4"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3 min-w-0">
                <ProviderIcon providerId={tool.iconId} size={36} />
                <div className="min-w-0">
                  <h3 className="font-semibold text-sm text-text-main truncate">{tool.name}</h3>
                  <p className="text-xs text-text-muted line-clamp-2 mt-0.5">{tool.description}</p>
                </div>
              </div>
              <Badge variant={tool.protocol === "anthropic" ? "primary" : "info"} size="sm">
                {tool.protocol}
              </Badge>
            </div>

            <div className="flex items-center justify-between pt-2 border-t border-border-subtle">
              <span className="text-[11px] font-mono text-text-muted truncate max-w-[190px]">
                {tool.configPath}
              </span>
              <Button size="xs" variant="outline" icon="tune">
                {t("cli.configure")}
              </Button>
            </div>
          </Card>
        ))}
      </div>

      <Modal
        isOpen={Boolean(selectedTool)}
        onClose={() => setSelectedTool(null)}
        title={selectedTool ? `${selectedTool.name} — ${t("cli.configure")}` : ""}
        size="lg"
      >
        {selectedTool && (
          <div className="flex flex-col gap-4">
            <div className="flex items-center gap-2 text-xs text-text-muted">
              <span className="material-symbols-outlined text-[16px]">description</span>
              <code className="font-mono">{selectedTool.configPath}</code>
            </div>

            <div className="flex flex-col gap-3">
              {noApiKeys ? (
                <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-600 dark:text-amber-400 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                  <div className="flex items-start gap-2">
                    <span className="material-symbols-outlined text-[16px] shrink-0">key_off</span>
                    <span>No API keys found. Create an API key first to generate CLI configuration.</span>
                  </div>
                  <Button
                    size="xs"
                    variant="secondary"
                    icon="key"
                    onClick={() => {
                      setSelectedTool(null);
                      window.history.pushState({}, "", "/endpoint");
                      window.dispatchEvent(new PopStateEvent("popstate"));
                    }}
                  >
                    Create API Key
                  </Button>
                </div>
              ) : (
                <Select
                  label={t("cli.selectKey")}
                  options={keyOptions}
                  value={selectedKeyId}
                  onChange={(e) => setSelectedKeyId(e.target.value)}
                  hint={
                    keyRestricted
                      ? t("cli.restrictedKeyHint", {
                          count: (selectedKey?.allowedModels || []).length,
                        })
                      : t("cli.unrestrictedKeyHint")
                  }
                />
              )}

              {/* Models / Combos picker (opens ModelSelectModal like Restricted Models) */}
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <label className="text-sm font-medium text-text-main">{t("cli.selectModel")}</label>
                    {selectedModels.length > 0 && (
                      <span className="text-[11px] font-medium text-primary">
                        ({selectedModels.length} selected)
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5">
                    {selectedModels.length > 0 && (
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => setSelectedModels([])}
                      >
                        Clear
                      </Button>
                    )}
                    <Button
                      size="xs"
                      variant="secondary"
                      icon="add"
                      onClick={() => setModelPickerOpen(true)}
                      disabled={noApiKeys || modelOptions.length === 0}
                    >
                      Select Models
                    </Button>
                  </div>
                </div>

                {selectedModels.length > 0 ? (
                  <div
                    className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto rounded-xl border border-border-subtle bg-surface-2/40 p-2"
                    data-cli-selected-models
                  >
                    {selectedModels.map((v) => (
                      <span
                        key={v}
                        className="inline-flex items-center gap-1 rounded-lg border border-primary/30 bg-primary/10 px-2 py-0.5 text-[11px] font-mono text-primary"
                      >
                        <span className="break-all">{v}</span>
                        <button
                          type="button"
                          aria-label={`Remove ${v}`}
                          onClick={() => setSelectedModels((cur) => cur.filter((x) => x !== v))}
                          className="material-symbols-outlined text-[13px] leading-none hover:text-red-500 cursor-pointer"
                        >
                          close
                        </button>
                      </span>
                    ))}
                  </div>
                ) : (
                  <p className="text-xs text-text-muted">
                    {modelOptions.length === 0 ? t("cli.noModelsForKey") : "Click Select Models to pick models or combos."}
                  </p>
                )}
              </div>
            </div>

            {unknownOptions.length > 0 && (
              <div className="rounded-xl border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-600 dark:text-red-400 flex items-start gap-2">
                <span className="material-symbols-outlined text-[16px] shrink-0">link_off</span>
                <div className="min-w-0 flex flex-col gap-1">
                  <span>{t("cli.unknownFiltered", { count: unknownOptions.length })}</span>
                  <code className="font-mono break-all">
                    {unknownOptions.map((o) => o.value).join(", ")}
                  </code>
                </div>
              </div>
            )}

            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between">
                <label className="text-sm font-medium text-text-main">{t("cli.snippet")}</label>
                <Button
                  size="xs"
                  variant="secondary"
                  icon={copied ? "check" : "content_copy"}
                  onClick={handleCopy}
                  disabled={noApiKeys || !selectedKey || noUsableModel || usableModels.length === 0}
                >
                  {copied ? t("common.copied") : t("common.copy")}
                </Button>
              </div>
              {noApiKeys || !selectedKey || noUsableModel || usableModels.length === 0 ? (
                <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-600 dark:text-amber-400 flex items-start gap-2">
                  <span className="material-symbols-outlined text-[16px] shrink-0">warning</span>
                  <span>
                    {noApiKeys || !selectedKey
                      ? "Select or create an API key to generate the configuration snippet."
                      : modelOptions.length === 0
                        ? t("cli.snippetNoModels")
                        : "Select at least one model to generate the configuration snippet."}
                  </span>
                </div>
              ) : (
                <>
                  <pre className="max-h-72 overflow-auto rounded-xl border border-border-subtle bg-bg p-3 text-[11px] leading-relaxed font-mono text-text-main whitespace-pre-wrap break-all">
                    {snippet}
                  </pre>
                  {droppedNote && (
                    <div
                      className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-600 dark:text-amber-400 flex items-start gap-2"
                      data-cli-dropped-note
                    >
                      <span className="material-symbols-outlined text-[16px] shrink-0">info</span>
                      <span>{droppedNote}</span>
                    </div>
                  )}
                </>
              )}
            </div>

            {!noApiKeys && selectedKey && (decideAllowed ? (
              <div className="flex flex-col gap-2 rounded-xl border border-border-subtle bg-surface-2/40 p-3">
                <div>
                  <p className="text-sm font-semibold text-text-main">{t("cli.decideSection")}</p>
                  <p className="text-xs text-text-muted mt-0.5">{t("cli.decideDesc")}</p>
                </div>
                <pre className="max-h-56 overflow-auto rounded-lg border border-border-subtle bg-bg p-3 text-[11px] leading-relaxed font-mono text-text-main whitespace-pre-wrap break-all">
                  {decideCurl}
                </pre>
              </div>
            ) : (
              <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-600 dark:text-amber-400 flex items-start gap-2">
                <span className="material-symbols-outlined text-[16px] shrink-0">warning</span>
                <span>{t("cli.decideKeyNote")}</span>
              </div>
            ))}
          </div>
        )}
      </Modal>

      <ModelSelectModal
        isOpen={modelPickerOpen}
        onClose={() => setModelPickerOpen(false)}
        title={t("cli.selectModel")}
        providers={pickerProviders}
        combos={pickerCombos}
        addedModelValues={selectedModels}
        allowProviderWildcard={false}
        expandProviderModels
        onSelect={handlePickerSelect}
        onDeselect={handlePickerDeselect}
        onSelectBatch={handlePickerSelectBatch}
        onDeselectBatch={handlePickerDeselectBatch}
      />
    </div>
  );
}
