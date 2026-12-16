import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiFetch, type AdminConfigResponse, type ComboConfig, type ApiKeyItem } from "@web/lib/api";
import { useI18n } from "@web/i18n";
import { useToast } from "@web/lib/toast";
import {
  hasConcreteModel,
  isKeyRestricted,
  keyOptionLabel,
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

interface CliSlotDef {
  key: string;
  label: string;
  envName?: string;
}

interface CliToolDef {
  id: string;
  iconId: string;
  name: string;
  description: string;
  protocol: "openai" | "anthropic";
  configPath: string;
  /** Fixed model slots for tools that map explicit tiers/single model. */
  slots?: CliSlotDef[];
  /**
   * Builds the config for the selected models (selection order or slot order).
   */
  buildSnippet: (opts: { baseUrl: string; rootUrl: string; apiKey: string; models: string[] }) => string;
}

interface ToolConfigState {
  keyId: string;
  /** Multi-model selection (may contain `provider/*` which expands in snippet). */
  models: string[];
  /** Explicit per-slot model mapping for fixed-slot tools. */
  slots: string[];
}

function maskTokenForDisplay(token: string): string {
  const t = (token || "").trim();
  if (!t || t.length <= 10) return "••••••••";
  return `${t.slice(0, 6)}••••••••${t.slice(-4)}`;
}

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
    slots: [
      { key: "model", label: "Default Model", envName: "ANTHROPIC_MODEL" },
      { key: "opus", label: "Opus Model", envName: "ANTHROPIC_DEFAULT_OPUS_MODEL" },
      { key: "sonnet", label: "Sonnet Model", envName: "ANTHROPIC_DEFAULT_SONNET_MODEL" },
      { key: "haiku", label: "Haiku Model", envName: "ANTHROPIC_DEFAULT_HAIKU_MODEL" },
    ],
    buildSnippet: ({ rootUrl, apiKey, models }) => {
      const pick = (index: number) => models[index] || models[0];
      return JSON.stringify(
        {
          env: {
            ANTHROPIC_BASE_URL: rootUrl,
            ANTHROPIC_AUTH_TOKEN: apiKey,
            ANTHROPIC_MODEL: pick(0),
            ANTHROPIC_DEFAULT_OPUS_MODEL: pick(1),
            ANTHROPIC_DEFAULT_SONNET_MODEL: pick(2),
            ANTHROPIC_DEFAULT_HAIKU_MODEL: pick(3),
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
    slots: [{ key: "model", label: "Model" }],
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
    slots: [{ key: "model", label: "Model" }],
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
  /** Independent configuration state per CLI tool id (`opencode`, `claude`, `deepseek-tui`, `codex`). */
  const [toolConfigs, setToolConfigs] = useState<Record<string, ToolConfigState>>({});
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  /** Which slot index is currently being picked for fixed-slot tools (null = multi-model picker). */
  const [activeSlotIndex, setActiveSlotIndex] = useState<number | null>(null);
  const [copiedKey, setCopiedKey] = useState("");
  const [revealToken, setRevealToken] = useState(false);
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
      setKeyItems(vkRes.keys || []);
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

  const activeToolId = selectedTool?.id || "";
  const defaultKeyId = keyItems[0]?.id || "";
  const currentConfig: ToolConfigState = useMemo(() => {
    const stored = activeToolId ? toolConfigs[activeToolId] : undefined;
    const keyId =
      stored?.keyId && keyItems.some((k) => k.id === stored.keyId)
        ? stored.keyId
        : defaultKeyId;
    return {
      keyId,
      models: stored?.models || [],
      slots: stored?.slots || [],
    };
  }, [activeToolId, toolConfigs, keyItems, defaultKeyId]);

  const selectedKeyId = currentConfig.keyId;
  const selectedKey = useMemo(
    () => keyItems.find((k) => k.id === selectedKeyId) || null,
    [keyItems, selectedKeyId]
  );
  const keyRestricted = isKeyRestricted(selectedKey);

  // Providers & combos strictly scoped to what the currently selected API key allows.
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

  const updateCurrentTool = useCallback(
    (updater: (prev: ToolConfigState) => ToolConfigState) => {
      if (!activeToolId) return;
      setToolConfigs((all) => {
        const base: ToolConfigState = all[activeToolId] || {
          keyId: defaultKeyId,
          models: [],
          slots: [],
        };
        return { ...all, [activeToolId]: updater(base) };
      });
    },
    [activeToolId, defaultKeyId]
  );

  /** Build the initial model list for a key (auto-loads restricted key's allowed entries). */
  const buildDefaultSelectionForKey = useCallback(
    (
      tool: CliToolDef,
      key: ApiKeyItem | null,
      scopedProviders: AdminConfigResponse["providers"],
      scopedCombos: ComboConfig[],
      scopedOptions: CliModelOption[]
    ): { models: string[]; slots: string[] } => {
      const firstConcrete = scopedOptions.find((o) => !o.wildcard && !o.unknown)?.value || "";
      if (tool.slots && tool.slots.length > 0) {
        const concreteList = scopedOptions.filter((o) => !o.wildcard && !o.unknown).map((o) => o.value);
        const slots = tool.slots.map((_, idx) => concreteList[idx] || firstConcrete || "");
        return { models: [], slots };
      }
      // Multi-model tool: if key is restricted, auto-load all its allowed models/wildcards!
      if (isKeyRestricted(key)) {
        const allowedRaw = (key?.allowedModels || []).map((s) => s.trim()).filter(Boolean);
        const validProviderIds = new Set(scopedProviders.map((p) => p.id.toLowerCase()));
        const validComboIds = new Map(scopedCombos.map((c) => [c.id.toLowerCase(), c.id]));
        const validConcreteMap = new Map(
          scopedOptions.filter((o) => !o.wildcard && !o.unknown).map((o) => [o.value.toLowerCase(), o.value])
        );
        const loaded: string[] = [];
        for (const raw of allowedRaw) {
          const lower = raw.toLowerCase();
          if (lower.endsWith("/*")) {
            const pid = lower.slice(0, -2);
            if (validProviderIds.has(pid) && !loaded.includes(`${pid}/*`)) {
              loaded.push(`${pid}/*`);
            }
            continue;
          }
          const comboId = validComboIds.get(lower);
          if (comboId && !loaded.includes(comboId)) {
            loaded.push(comboId);
            continue;
          }
          const exact = validConcreteMap.get(lower);
          if (exact && !loaded.includes(exact)) {
            loaded.push(exact);
            continue;
          }
          // Bare model id matching a scoped provider model
          for (const p of scopedProviders) {
            for (const m of p.models || []) {
              const bare = m.startsWith(`${p.id}/`) ? m.slice(p.id.length + 1) : m;
              if (bare.toLowerCase() === lower) {
                const full = `${p.id}/${bare}`;
                if (!loaded.includes(full)) loaded.push(full);
              }
            }
          }
        }
        return { models: loaded.length > 0 ? loaded : firstConcrete ? [firstConcrete] : [], slots: [] };
      }
      return { models: firstConcrete ? [firstConcrete] : [], slots: [] };
    },
    []
  );

  // Re-validate or initialize the active tool's selection when the tool, key, or catalogue changes.
  const catalogueKey = `${keyItems.length}:${combos.length}:${providers.length}`;
  const scopedRef = useRef({ pickerProviders, pickerCombos, modelOptions });
  scopedRef.current = { pickerProviders, pickerCombos, modelOptions };

  useEffect(() => {
    if (!selectedTool) return;
    const { pickerProviders: sp, pickerCombos: sc, modelOptions: opts } = scopedRef.current;
    if (opts.length === 0) return;

    const validProviderWildcards = new Set(sp.map((p) => `${p.id.toLowerCase()}/*`));
    const validOptionSet = new Set(opts.filter((o) => !o.unknown).map((o) => o.value));

    updateCurrentTool((prev) => {
      if (selectedTool.slots && selectedTool.slots.length > 0) {
        const defaults = buildDefaultSelectionForKey(selectedTool, selectedKey, sp, sc, opts);
        const nextSlots = selectedTool.slots.map((_, idx) => {
          const cur = prev.slots[idx];
          return cur && validOptionSet.has(cur) ? cur : defaults.slots[idx] || "";
        });
        const changed =
          nextSlots.length !== prev.slots.length ||
          nextSlots.some((v, i) => v !== prev.slots[i]);
        return changed ? { ...prev, keyId: selectedKeyId, slots: nextSlots } : prev;
      }

      // Multi-model tool: keep only valid concrete models, combos, or `provider/*` wildcards.
      const kept = prev.models.filter((v) => {
        if (v.endsWith("/*")) return validProviderWildcards.has(v.toLowerCase());
        return validOptionSet.has(v);
      });
      if (kept.length > 0) {
        const same = kept.length === prev.models.length && kept.every((v, i) => v === prev.models[i]);
        return same ? prev : { ...prev, keyId: selectedKeyId, models: kept };
      }
      const defaults = buildDefaultSelectionForKey(selectedTool, selectedKey, sp, sc, opts);
      return { ...prev, keyId: selectedKeyId, models: defaults.models };
    });
  }, [activeToolId, selectedKeyId, keyRestricted, catalogueKey, selectedTool, selectedKey, updateCurrentTool, buildDefaultSelectionForKey]);

  const handleSelectKey = (nextKeyId: string) => {
    if (!selectedTool) return;
    const nextKey = keyItems.find((k) => k.id === nextKeyId) || null;
    const nextRestricted = isKeyRestricted(nextKey);
    const allowed = new Set((nextKey?.allowedModels || []).map((m) => m.trim().toLowerCase()));
    const nextProviders = !nextRestricted
      ? providers
      : providers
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
    const nextCombos = !nextRestricted
      ? combos
      : combos.filter((c) => allowed.has(c.id.toLowerCase()));
    const nextOptions = listCliModelOptions(nextProviders, nextCombos);
    const defaults = buildDefaultSelectionForKey(
      selectedTool,
      nextKey,
      nextProviders,
      nextCombos,
      nextOptions
    );
    // Immediately load the new key's scoped models/slots.
    updateCurrentTool(() => ({
      keyId: nextKeyId,
      models: defaults.models,
      slots: defaults.slots,
    }));
  };

  const selectedModels = currentConfig.models;
  const selectedSlots = currentConfig.slots;
  const keyValue = selectedKey ? selectedKey.id : "";
  const noApiKeys = !dataLoading && keyItems.length === 0;

  /** P2-7: with no concrete model there is nothing a snippet could call. */
  const noUsableModel = modelOptions.length === 0 || !hasConcreteModel(modelOptions);
  const selectedUnknown = selectedModels.some((v) => unknownOptions.some((o) => o.value === v));

  /**
   * Concrete models sent to `buildSnippet`:
   * - For fixed-slot tools: exact slot array `[slot0, slot1, ...]`.
   * - For multi-model tools: expands any `provider/*` wildcard into all concrete
   *   models of that provider allowed by the selected key (never emits `provider/*`).
   */
  const usableModels = useMemo(() => {
    if (!selectedTool) return [];
    const validSet = new Set(
      modelOptions.filter((o) => !o.unknown && !o.wildcard).map((o) => o.value)
    );
    if (selectedTool.slots && selectedTool.slots.length > 0) {
      const resolved = selectedSlots.map((v) => (v && validSet.has(v) ? v : ""));
      const firstValid = resolved.find(Boolean);
      if (!firstValid) return [];
      return resolved.map((v) => v || firstValid);
    }
    const expanded: string[] = [];
    const seen = new Set<string>();
    const pushUnique = (val: string) => {
      if (!val || seen.has(val) || !validSet.has(val)) return;
      seen.add(val);
      expanded.push(val);
    };
    for (const entry of selectedModels) {
      if (entry.endsWith("/*")) {
        const pid = entry.slice(0, -2).toLowerCase();
        const prov = pickerProviders.find((p) => p.id.toLowerCase() === pid);
        if (prov) {
          for (const m of prov.models || []) {
            const bare = m.startsWith(`${prov.id}/`) ? m.slice(prov.id.length + 1) : m;
            pushUnique(`${prov.id}/${bare}`);
          }
        }
      } else {
        pushUnique(entry);
      }
    }
    return expanded;
  }, [selectedTool, selectedSlots, selectedModels, modelOptions, pickerProviders]);

  const snippet = useMemo(() => {
    if (!selectedTool || !selectedKey || noUsableModel || selectedUnknown || usableModels.length === 0) return "";
    return selectedTool.buildSnippet({
      baseUrl: `${origin}/v1`,
      rootUrl: origin,
      apiKey: keyValue,
      models: usableModels,
    });
  }, [selectedTool, selectedKey, origin, keyValue, usableModels, noUsableModel, selectedUnknown]);

  /** Masked preview of the snippet (hides the real API key on screen; Copy uses `snippet`). */
  const displaySnippet = useMemo(() => {
    if (!snippet) return "";
    if (revealToken || !keyValue) return snippet;
    return snippet.split(keyValue).join(maskTokenForDisplay(keyValue));
  }, [snippet, revealToken, keyValue]);

  /** A combo tick adds all of its target models (and vice versa). */
  const handleToggleCombo = (comboId: string, nextSelected: boolean) => {
    const combo = pickerCombos.find((c) => c.id === comboId);
    const targets = (combo?.targets || [])
      .map((target) => `${target.provider}/${target.model}`)
      .filter((value) => modelOptions.some((o) => o.value === value && !o.unknown));
    updateCurrentTool((prev) => {
      if (!nextSelected) {
        return { ...prev, models: prev.models.filter((v) => v !== comboId && !targets.includes(v)) };
      }
      const next = [...prev.models];
      if (!next.includes(comboId)) next.push(comboId);
      for (const target of targets) if (!next.includes(target)) next.push(target);
      return { ...prev, models: next };
    });
  };

  const handlePickerSelect = (item: SelectableModelItem) => {
    if (activeSlotIndex !== null && selectedTool?.slots) {
      updateCurrentTool((prev) => {
        const nextSlots = selectedTool.slots!.map((_, idx) => prev.slots[idx] || "");
        nextSlots[activeSlotIndex] = item.value;
        return { ...prev, slots: nextSlots };
      });
      setModelPickerOpen(false);
      setActiveSlotIndex(null);
      return;
    }
    if (item.value.endsWith("/*")) {
      // Selecting a whole provider highlights ONLY the provider header (stores `provider/*`)
      // and drops individual child entries of that provider; snippet expands it to real models.
      const prefix = `${item.value.slice(0, -2).toLowerCase()}/`;
      updateCurrentTool((prev) => {
        const filtered = prev.models.filter(
          (v) => v.toLowerCase() !== item.value.toLowerCase() && !v.toLowerCase().startsWith(prefix)
        );
        return { ...prev, models: [...filtered, item.value] };
      });
      return;
    }
    if (pickerCombos.some((c) => c.id === item.value)) {
      handleToggleCombo(item.value, true);
      return;
    }
    updateCurrentTool((prev) => ({
      ...prev,
      models: prev.models.includes(item.value) ? prev.models : [...prev.models, item.value],
    }));
  };

  const handlePickerDeselect = (item: SelectableModelItem) => {
    if (activeSlotIndex !== null) return;
    if (pickerCombos.some((c) => c.id === item.value)) {
      handleToggleCombo(item.value, false);
      return;
    }
    updateCurrentTool((prev) => ({
      ...prev,
      models: prev.models.filter((v) => v.toLowerCase() !== item.value.toLowerCase()),
    }));
  };

  const handlePickerSelectBatch = (items: SelectableModelItem[]) => {
    if (activeSlotIndex !== null) return;
    updateCurrentTool((prev) => {
      const next = [...prev.models];
      for (const item of items) {
        if (!next.includes(item.value)) next.push(item.value);
      }
      return { ...prev, models: next };
    });
  };

  const handlePickerDeselectBatch = (items: SelectableModelItem[]) => {
    if (activeSlotIndex !== null) return;
    const remove = new Set(items.map((i) => i.value.toLowerCase()));
    updateCurrentTool((prev) => ({
      ...prev,
      models: prev.models.filter((v) => !remove.has(v.toLowerCase())),
    }));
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
  const displayDecideCurl = useMemo(() => {
    if (revealToken || !keyValue) return decideCurl;
    return decideCurl.split(keyValue).join(maskTokenForDisplay(keyValue));
  }, [decideCurl, revealToken, keyValue]);

  const handleCopyText = async (text: string, kind: "snippet" | "decide") => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(kind);
      setTimeout(() => setCopiedKey(""), 1800);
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
            onClick={() => {
              setSelectedTool(tool);
              setRevealToken(false);
              setActiveSlotIndex(null);
            }}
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
        onClose={() => {
          setSelectedTool(null);
          setActiveSlotIndex(null);
          setModelPickerOpen(false);
        }}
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
                  onChange={(e) => handleSelectKey(e.target.value)}
                  hint={
                    keyRestricted
                      ? t("cli.restrictedKeyHint", {
                          count: (selectedKey?.allowedModels || []).length,
                        })
                      : t("cli.unrestrictedKeyHint")
                  }
                />
              )}

              {/* Fixed-slot tools (Claude Code 4 slots, DeepSeek TUI / Codex 1 slot) vs Multi-model (OpenCode) */}
              {selectedTool.slots && selectedTool.slots.length > 0 ? (
                <div className="flex flex-col gap-2">
                  <label className="text-sm font-medium text-text-main">{t("cli.selectModel")}</label>
                  <div className="flex flex-col gap-2 rounded-xl border border-border-subtle bg-surface-2/30 p-2.5">
                    {selectedTool.slots.map((slot, idx) => {
                      const mapped = selectedSlots[idx] || "";
                      return (
                        <div
                          key={slot.key}
                          className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 rounded-lg border border-border-subtle bg-bg px-3 py-2"
                        >
                          <div className="min-w-0 flex flex-col">
                            <span className="text-xs font-semibold text-text-main">{slot.label}</span>
                            {slot.envName && (
                              <code className="text-[10px] font-mono text-text-muted">{slot.envName}</code>
                            )}
                          </div>
                          <div className="flex items-center justify-between sm:justify-end gap-2 min-w-0">
                            <code className="text-xs font-mono text-primary truncate max-w-[220px] sm:max-w-[260px]">
                              {mapped || "—"}
                            </code>
                            <Button
                              size="xs"
                              variant="secondary"
                              icon="tune"
                              disabled={noApiKeys || modelOptions.length === 0}
                              onClick={() => {
                                setActiveSlotIndex(idx);
                                setModelPickerOpen(true);
                              }}
                            >
                              Select
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <label className="text-sm font-medium text-text-main">{t("cli.selectModel")}</label>
                      {usableModels.length > 0 && (
                        <span className="text-[11px] font-medium text-primary">
                          ({usableModels.length} models)
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5">
                      {selectedModels.length > 0 && (
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => updateCurrentTool((prev) => ({ ...prev, models: [] }))}
                        >
                          Clear
                        </Button>
                      )}
                      <Button
                        size="xs"
                        variant="secondary"
                        icon="add"
                        onClick={() => {
                          setActiveSlotIndex(null);
                          setModelPickerOpen(true);
                        }}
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
                            onClick={() =>
                              updateCurrentTool((prev) => ({
                                ...prev,
                                models: prev.models.filter((x) => x !== v),
                              }))
                            }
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
              )}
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
              <div className="flex items-center justify-between gap-2">
                <label className="text-sm font-medium text-text-main">{t("cli.snippet")}</label>
                <div className="flex items-center gap-1.5">
                  {keyValue && (
                    <Button
                      size="xs"
                      variant="ghost"
                      icon={revealToken ? "visibility_off" : "visibility"}
                      onClick={() => setRevealToken((v) => !v)}
                      title={revealToken ? "Hide token" : "Show token"}
                    >
                      {revealToken ? "Hide" : "Show"}
                    </Button>
                  )}
                  <Button
                    size="xs"
                    variant="secondary"
                    icon={copiedKey === "snippet" ? "check" : "content_copy"}
                    onClick={() => void handleCopyText(snippet, "snippet")}
                    disabled={noApiKeys || !selectedKey || noUsableModel || selectedUnknown || usableModels.length === 0}
                  >
                    {copiedKey === "snippet" ? t("common.copied") : t("common.copy")}
                  </Button>
                </div>
              </div>
              {noApiKeys || !selectedKey || noUsableModel || selectedUnknown || usableModels.length === 0 ? (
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
                <pre className="max-h-72 overflow-auto rounded-xl border border-border-subtle bg-bg p-3 text-[11px] leading-relaxed font-mono text-text-main whitespace-pre-wrap break-all">
                  {displaySnippet}
                </pre>
              )}
            </div>

            {!noApiKeys && selectedKey && (decideAllowed ? (
              <div className="flex flex-col gap-2 rounded-xl border border-border-subtle bg-surface-2/40 p-3">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <p className="text-sm font-semibold text-text-main">{t("cli.decideSection")}</p>
                    <p className="text-xs text-text-muted mt-0.5">{t("cli.decideDesc")}</p>
                  </div>
                  <Button
                    size="xs"
                    variant="secondary"
                    icon={copiedKey === "decide" ? "check" : "content_copy"}
                    onClick={() => void handleCopyText(decideCurl, "decide")}
                  >
                    {copiedKey === "decide" ? t("common.copied") : t("common.copy")}
                  </Button>
                </div>
                <pre className="max-h-56 overflow-auto rounded-lg border border-border-subtle bg-bg p-3 text-[11px] leading-relaxed font-mono text-text-main whitespace-pre-wrap break-all">
                  {displayDecideCurl}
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
        onClose={() => {
          setModelPickerOpen(false);
          setActiveSlotIndex(null);
        }}
        title={
          activeSlotIndex !== null && selectedTool?.slots?.[activeSlotIndex]
            ? `${selectedTool.name} — ${selectedTool.slots[activeSlotIndex].label}`
            : t("cli.selectModel")
        }
        providers={pickerProviders}
        combos={pickerCombos}
        addedModelValues={
          activeSlotIndex !== null
            ? selectedSlots[activeSlotIndex]
              ? [selectedSlots[activeSlotIndex]]
              : []
            : selectedModels
        }
        closeOnSelect={activeSlotIndex !== null}
        allowProviderWildcard={activeSlotIndex === null}
        onSelect={handlePickerSelect}
        onDeselect={handlePickerDeselect}
        onSelectBatch={handlePickerSelectBatch}
        onDeselectBatch={handlePickerDeselectBatch}
      />
    </div>
  );
}
