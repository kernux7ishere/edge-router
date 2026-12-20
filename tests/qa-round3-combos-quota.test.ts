import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { compileTargets, deriveChatList } from "@/models/compile";
import { KIND } from "@/models/types";
import type { DictKv } from "@/models/dict";
import {
  QUOTA_AUTO_REFRESH_STORAGE_KEY,
  pickValidModel,
  readQuotaAutoRefresh,
  writeQuotaAutoRefresh,
  type StringStorage,
} from "@web/lib/cliModels";

/**
 * QA-ROUND3 (2026-12-08) items P2-17 / P2-18 / P2-19 / P2-S3 / P2-R1 and the
 * dangling-combo-id `/v1/models` guard. Component-level behaviour (P2-17's
 * inline confirm) is checked from the source, as the node suite has no
 * renderer; the pure helpers are unit tested.
 */

const root = path.resolve(__dirname, "..");
const read = (rel: string) => readFileSync(path.join(root, rel), "utf8");

function memoryKv(seed: Record<string, string> = {}) {
  const data = new Map(Object.entries(seed));
  return {
    data,
    stats: { reads: 0, writes: 0 },
    // KV's second argument is the value TYPE (`"json"` etc.), not a key; the
    // plural form returns a Map.
    get: async (key: string | string[]) =>
      Array.isArray(key)
        ? new Map(key.map((k) => [k, data.get(k) ?? null]))
        : (data.get(key) ?? null),
    put: async (key: string, value: string) => {
      data.set(key, value);
    },
  } as unknown as DictKv & { data: Map<string, string>; stats: { reads: number; writes: number } };
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === ".git" || entry === "dist") continue;
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx|md|json)$/.test(entry)) out.push(full);
  }
  return out;
}

// ---------------------------------------------------------------------------
// P2-19: default combos removed from code and from references
// ---------------------------------------------------------------------------
describe("P2-19 default combos are gone", () => {
  const forbidden =
    /\bomni-free\b|\bomni-best-tools\b|\bomni-code\b|\bomni-fast\b|\bbuildDefaultCombos\b|\bDEFAULT_COMBOS\b|\bSTATIC_COMBO_DEFINITIONS\b|\bKEYLESS_COMBO/;

  it("no src/web/tests/docs file still references a built-in default combo", () => {
    const hits: string[] = [];
    for (const dir of ["src", "web", "tests", "public", "scripts"]) {
      const abs = path.join(root, dir);
      try {
        statSync(abs);
      } catch {
        continue;
      }
      for (const file of walk(abs)) {
        const rel = path.relative(root, file);
        // This test file names the patterns it forbids; the task briefs also do.
        if (rel === path.relative(root, __filename)) continue;
        if (/^OPENCODE-TASKS/.test(rel)) continue;
        const text = readFileSync(file, "utf8");
        if (forbidden.test(text)) hits.push(rel);
      }
    }
    expect(hits).toEqual([]);
  });

  it("store.ts tolerates (ignores) legacy `_deletedDefaultCombos` in old KV", () => {
    const src = read("src/admin/store.ts");
    // Only a tolerate-read comment may mention the flag.
    const mentions = src.match(/_deletedDefaultCombos/g) || [];
    expect(mentions.length).toBeGreaterThan(0);
    // The type no longer declares it and no code path writes it.
    // Only a tolerate-read comment may mention the flags (no field declaration).
    expect(src).not.toMatch(/^  _deletedDefaultCombos\??:/m);
    expect(src).not.toMatch(/^  _keylessCombosMigrated\??:/m);
    expect(src).not.toMatch(/cfg\._deletedDefaultCombos\s*(=|\.push)/);
    expect(src).not.toContain("_keylessCombosMigrated: cfg");
  });

  it("deleteCombo no longer records deleted defaults", () => {
    const src = read("src/admin/store.ts");
    const start = src.indexOf("export async function deleteCombo");
    const body = src.slice(start, src.indexOf("}", src.indexOf("{", start)) + 1);
    expect(body).not.toContain("_deletedDefaultCombos");
    expect(body).toContain("delete cfg.combos[comboId]");
  });

  it("POST /combos no longer filters the deleted-defaults list", () => {
    const src = read("src/admin/routes.ts");
    expect(src).not.toContain("_deletedDefaultCombos");
  });

  it("Combos page has an explicit empty state with a create action", () => {
    const src = read("web/src/pages/CombosPage.tsx");
    expect(src).toContain("combos.emptyTitle");
    expect(src).toContain("combos.empty");
    expect(src).toMatch(/combos\.length === 0 \?/);
  });
});

// ---------------------------------------------------------------------------
// P2-17: inline warning + explicit confirm before saving bad steps
// ---------------------------------------------------------------------------
describe("P2-17 Combos save warns inline and requires a confirm", () => {
  const src = read("web/src/pages/CombosPage.tsx");

  it("renders the issues inline inside the modal and gates the save", () => {
    expect(src).toContain('id="combo-step-warning"');
    expect(src).toContain("combos.saveWarningTitle");
    expect(src).toContain("combos.saveWarningConfirm");
    expect(src).toContain("issuesConfirmed");
    // The save handler returns early until the admin ticks the confirm box.
    expect(src).toMatch(/if \(formIssues\.length > 0 && !issuesConfirmed\) \{/);
  });

  it("no longer fires the warning as a toast while saving", () => {
    expect(src).not.toMatch(/notify\("warning",\s*`\$\{t\("combos\.saveWarningTitle"\)\}/);
  });
});

// ---------------------------------------------------------------------------
// P2-18: quota auto-refresh persistence
// ---------------------------------------------------------------------------
describe("P2-18 quota auto-refresh is persisted", () => {
  function storage(initial: Record<string, string> = {}): StringStorage & { data: Record<string, string> } {
    const data = { ...initial };
    return {
      data,
      getItem: (key) => (key in data ? data[key] : null),
      setItem: (key, value) => {
        data[key] = value;
      },
    };
  }

  it("defaults to on when the key is absent", () => {
    expect(QUOTA_AUTO_REFRESH_STORAGE_KEY).toBe("quota.autoRefresh");
    expect(readQuotaAutoRefresh(storage())).toBe(true);
    expect(readQuotaAutoRefresh(null)).toBe(true);
  });

  it("round-trips an explicit off state", () => {
    const s = storage();
    writeQuotaAutoRefresh(false, s);
    expect(s.data["quota.autoRefresh"]).toBe("false");
    expect(readQuotaAutoRefresh(s)).toBe(false);
    writeQuotaAutoRefresh(true, s);
    expect(readQuotaAutoRefresh(s)).toBe(true);
  });

  it("survives a throwing storage", () => {
    const broken: StringStorage = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
    };
    expect(readQuotaAutoRefresh(broken)).toBe(true);
    expect(() => writeQuotaAutoRefresh(false, broken)).not.toThrow();
  });

  it("the page reads at state init and writes on toggle", () => {
    const src = read("web/src/pages/QuotaPage.tsx");
    expect(src).toContain("readQuotaAutoRefresh");
    expect(src).toContain("writeQuotaAutoRefresh");
    expect(src).toMatch(/useState\(\(\) => readQuotaAutoRefresh\(/);
  });
});

// ---------------------------------------------------------------------------
// P2-R1: deriveChatList keeps multi-kind (chat|decision) models
// ---------------------------------------------------------------------------
describe("P2-R1 deriveChatList uses the kind bitmask", () => {
  it("keeps an override model whose kind is chat|decision in ?kind=chat", async () => {
    const kv = memoryKv();
    const mixed = KIND.CHAT | KIND.DECISION;
    await compileTargets(kv, [
      {
        providerId: "x",
        modelId: "mixed-model",
        override: { kind: mixed, caps: 0, ctx: 0 },
      },
      {
        providerId: "x",
        modelId: "chat-only",
        override: { kind: KIND.CHAT, caps: 0, ctx: 0 },
      },
      {
        providerId: "x",
        modelId: "decision-only",
        override: { kind: KIND.DECISION, caps: 0, ctx: 0 },
      },
    ]);
    const all = kv.data.get("model:list:all")!;
    const chat = JSON.parse(deriveChatList(all)) as string[];
    const ids = chat.map((frag) => (JSON.parse(frag) as { id: string }).id);
    expect(ids).toContain("mixed-model");
    expect(ids).toContain("chat-only");
    expect(ids).not.toContain("decision-only");
  });

  it("a pure decision model stays out of the chat list", () => {
    const all = JSON.stringify([`{"id":"d","object":"model","kind":${KIND.DECISION}}`]);
    expect(JSON.parse(deriveChatList(all))).toEqual([]);
  });

  it("tolerates a malformed payload", () => {
    expect(deriveChatList("not-json")).toBe("[]");
  });
});

// ---------------------------------------------------------------------------
// P2-S3 + CLI Tools default model
// ---------------------------------------------------------------------------
describe("P2-S3 defaultOutputStyle is validated", () => {
  const src = read("src/admin/routesSystem.ts");

  it("rejects an unknown output style with 400", () => {
    expect(src).toContain("GATEWAY_OUTPUT_STYLES");
    expect(src).toMatch(/if \(!GATEWAY_OUTPUT_STYLES\.has\(style\)\)/);
    // Same enum as `OutputStyle` in src/types/provider.ts.
    for (const style of ["none", "concise", "yagni", "ponytail", "action-first"]) {
      expect(src).toContain(`"${style}"`);
    }
  });
});

describe("CLI Tools default model (P2-19)", () => {
  it("has no hardcoded default combo model", () => {
    expect(read("web/src/pages/CliToolsPage.tsx")).toContain('useState("")');
  });

  it("pickValidModel falls back to the first concrete option or ''", () => {
    const concrete = [
      { value: "river/*", label: "river/*", kind: "combo" as const, wildcard: true },
      { value: "gemini/gemini-2.5-flash", label: "x", kind: "model" as const },
    ];
    expect(pickValidModel(concrete, "")).toBe("gemini/gemini-2.5-flash");
    expect(pickValidModel([], "stale")).toBe("");
    expect(
      pickValidModel([{ value: "river/*", label: "river/*", kind: "combo" as const, wildcard: true }], "x"),
    ).toBe("");
  });

  it("modelValue.ts no longer uses a default combo in its example", () => {
    expect(read("web/src/lib/modelValue.ts")).not.toContain("omni-free");
  });
});

// ---------------------------------------------------------------------------
// Old KV config with legacy combo flags must still load; user combos survive
// ---------------------------------------------------------------------------
describe("legacy KV config tolerance (P2-19)", () => {
  it("reading an old config with `_deletedDefaultCombos` does not crash", async () => {
    const { getAdminConfig, invalidateCache } = await import("@/admin/store");
    invalidateCache();
    const stored: Record<string, string> = {
      "admin:config": JSON.stringify({
        version: 4,
        _seq: 3,
        // Legacy flags from a build that generated default combos.
        _deletedDefaultCombos: ["omni-free", "omni-code"],
        _keylessCombosMigrated: true,
        providerStates: {},
        customProviders: {},
        modelStates: {},
        customModels: {},
        removedModels: {},
        virtualKeys: {},
        combos: {
          "my-combo": {
            id: "my-combo",
            name: "Mine",
            strategy: "priority",
            targets: [{ provider: "gemini", model: "gemini-3.8-flash", priority: 1 }],
            enabled: true,
          },
        },
      }),
    };
    const env = {
      OMNI_KEYS: {
        get: async (key: string) => stored[key] ?? null,
        put: async (key: string, value: string) => {
          stored[key] = value;
        },
      },
    } as unknown as import("@/types/provider").EnvBindings;
    const cfg = await getAdminConfig(env);
    expect(Object.keys(cfg.combos)).toEqual(["my-combo"]);
    expect((cfg as any)._deletedDefaultCombos).toBeUndefined();
    expect((cfg as any)._keylessCombosMigrated).toBeUndefined();
  });
});
