/**
 * Multi-kind contract (decision 2026-12-09).
 *
 * A model's `kind` is a bitmask and the classifier gives every model ONE
 * native kind. Multi-kind is only an explicit `chat|decision` override (the
 * P2-R1 mechanism: `(kind & KIND.CHAT) !== 0` keeps it in `?kind=chat`).
 *
 * Therefore a plain decision model (`@cf/cloudflare/clef-omni`) is decision
 * ONLY: it must be in `?kind=decision`, must NOT be in `?kind=chat`, and
 * `chat ∩ decision` is empty. Its `kinds` say `["decisions"]`, never `["chat"]`.
 */
import { describe, expect, it } from "vitest";
import {
  compileTargets,
  deriveChatList,
  fragmentKind,
  listDiagnostics,
  listEntriesFromStore,
  LIST_ENDPOINTS,
  LIST_PREFIX,
} from "@/models/compile";
import { KIND } from "@/models/types";
import type { DictKv } from "@/models/dict";
import { buildModelsBody, resetRouteCaches } from "@/models/routeCache";

function memoryKv(seed: Record<string, string> = {}) {
  const data = new Map(Object.entries(seed));
  const kv = {
    data,
    get: async (keyOrKeys: string | string[], type?: string) => {
      if (typeof keyOrKeys === "string" && type === undefined) return data.get(keyOrKeys) ?? null;
      const out = new Map<string, string | null>();
      for (const key of Array.isArray(keyOrKeys) ? keyOrKeys : [keyOrKeys]) out.set(key, data.get(key) ?? null);
      return out;
    },
    put: async (key: string, value: string) => {
      data.set(key, value);
    },
    list: async ({ prefix }: { prefix: string }) => ({
      keys: [...data.keys()].filter((name) => name.startsWith(prefix)).map((name) => ({ name })),
      list_complete: true,
      cursor: undefined,
    }),
  } as unknown as DictKv & { data: Map<string, string> };
  return kv;
}

const ids = (fragments: string[]) => fragments.map((frag) => JSON.parse(frag).id as string).sort();

/** The store values as the read path sees them (`model:list:*`). */
function storedLists(kv: DictKv & { data: Map<string, string> }) {
  const out: Partial<Record<string, string | null>> = {};
  for (const endpoint of LIST_ENDPOINTS) out[endpoint] = kv.data.get(`${LIST_PREFIX}${endpoint}`) ?? null;
  return out;
}

async function compiledStore() {
  resetRouteCaches();
  const kv = memoryKv();
  await compileTargets(kv, [
    { providerId: "groq", modelId: "llama-3.3-70b-versatile" },
    { providerId: "cf", modelId: "@cf/baai/bge-m3" },
    { providerId: "cf", modelId: "@cf/cloudflare/clef-omni" },
    { providerId: "cf", modelId: "@cf/baai/bge-reranker-v2-m3" },
  ]);
  await kv.put("model:synced", "1");
  return kv;
}

describe("a plain decision model is decision-only", () => {
  it("compile writes it into ?kind=decision only, never into all/chat", async () => {
    const kv = await compiledStore();
    const { ids: idSets } = listDiagnostics(storedLists(kv));

    // The contract, stated by the data: the decision model is in the decision
    // list and in no chat-capable list.
    expect(idSets.decision).toContain("cf/@cf/cloudflare/clef-omni");
    expect(idSets.decision).toContain("clef-omni");
    expect(idSets.chat).not.toContain("cf/@cf/cloudflare/clef-omni");
    expect(idSets.chat).not.toContain("clef-omni");
    expect(idSets.all).not.toContain("cf/@cf/cloudflare/clef-omni");
    expect(idSets.all).not.toContain("clef-omni");

    // The user's "overlap 0" is the contract, not a bug.
    expect(idSets.chat).toHaveLength(2); // bare + pinned chat route
    expect(idSets.decision).toHaveLength(2); // bare + pinned decision route
    expect(listDiagnostics(storedLists(kv)).chatOverlap.decision).toEqual([]);
    expect(listDiagnostics(storedLists(kv)).chatOverlap.embedding).toEqual([]);
    expect(listDiagnostics(storedLists(kv)).chatOverlap.rerank).toEqual([]);
  });

  it("the read path labels it ['decisions'] and leaves ?kind=chat alone", async () => {
    const kv = await compiledStore();
    // ?kind=decision wire body
    const decision = (await JSON.parse(await buildModelsBody(kv, "decision", undefined, 0))) as {
      data: Array<{ id: string; kinds?: string[]; kind_bits?: number }>;
    };
    const entry = decision.data.find((item) => item.id === "clef-omni");
    expect(entry?.kinds).toEqual(["decisions"]);
    expect(entry?.kind_bits).toBe(KIND.DECISION);

    // ?kind=chat never names it, and every chat entry says ["chat"].
    const chat = (await JSON.parse(await buildModelsBody(kv, "chat", undefined, 0))) as {
      data: Array<{ id: string; kinds?: string[] }>;
    };
    expect(chat.data.map((item) => item.id)).not.toContain("clef-omni");
    expect(chat.data.every((item) => item.kinds?.includes("chat"))).toBe(true);
    expect(chat.data.some((item) => item.kinds?.includes("decisions"))).toBe(false);

    // ?kind=embeddings entries say ["embeddings"], never ["chat"].
    const embeddings = (await JSON.parse(await buildModelsBody(kv, "embedding", undefined, 0))) as {
      data: Array<{ id: string; kinds?: string[]; kind_bits?: number }>;
    };
    expect(embeddings.data.length).toBeGreaterThan(0);
    for (const item of embeddings.data) {
      expect(item.kinds).toEqual(["embeddings"]);
      expect(item.kind_bits).toBe(KIND.EMBEDDING);
    }

    // ?kind=rerank too.
    const rerank = (await JSON.parse(await buildModelsBody(kv, "rerank", undefined, 0))) as {
      data: Array<{ id: string; kinds?: string[] }>;
    };
    expect(rerank.data.length).toBeGreaterThan(0);
    expect(rerank.data.every((item) => JSON.stringify(item.kinds) === JSON.stringify(["rerank"]))).toBe(true);
  });

  it("the decision list is stored (so a synced store never falls back for it)", async () => {
    const kv = await compiledStore();
    expect(kv.data.get(`${LIST_PREFIX}decision`)).toBeTruthy();
    expect(ids(JSON.parse(kv.data.get(`${LIST_PREFIX}decision`)!))).toContain("clef-omni");
    // The derived store lists agree with the stored ones (the derived `all`
    // is not "every model": a decision model must not sneak into chat).
    const derived = await listEntriesFromStore(kv);
    expect(derived.decision.map((frag) => JSON.parse(frag).id)).toContain("clef-omni");
    expect(derived.all.some((frag) => /clef/.test(frag))).toBe(false);
    expect(derived.chat.some((frag) => /clef/.test(frag))).toBe(false);
  });
});

describe("derived lists follow kind bits, not the list a model seems to belong to", () => {
  it("a decision-only store with no model:list:all keeps the decision model out of chat", async () => {
    resetRouteCaches();
    const kv = memoryKv();
    await compileTargets(kv, [{ providerId: "cf", modelId: "@cf/cloudflare/clef-omni" }]);
    // A partial sync: only the decision list landed.
    kv.data.delete(`${LIST_PREFIX}all`);
    kv.data.delete(`${LIST_PREFIX}chat`);
    const derived = await listEntriesFromStore(kv);
    expect(derived.all).toEqual([]);
    expect(derived.chat).toEqual([]);
    expect(derived.decision.map((frag) => JSON.parse(frag).id)).toContain("clef-omni");
  });

  it("a label-less decision fragment never becomes a chat model", async () => {
    resetRouteCaches();
    const kv = memoryKv({
      // Older sync: no `kind` field on the fragments.
      [`${LIST_PREFIX}all`]: JSON.stringify([`{"id":"llama-3.3-70b-versatile","object":"model"}`]),
      [`${LIST_PREFIX}chat`]: JSON.stringify([`{"id":"llama-3.3-70b-versatile","object":"model"}`]),
      [`${LIST_PREFIX}decision`]: JSON.stringify([`{"id":"clef-omni","object":"model"}`]),
      "model:synced": "1",
    });
    const chat = JSON.parse(deriveChatList(kv.data.get(`${LIST_PREFIX}all`)!)) as string[];
    expect(chat.map((frag) => JSON.parse(frag).id)).toEqual(["llama-3.3-70b-versatile"]);

    // `kinds` for a label-less fragment comes from list membership: the chat
    // entry says ["chat"], the decision entry says ["decisions"].
    const chatBody = (await JSON.parse(await buildModelsBody(kv, "chat", undefined, 0))) as {
      data: Array<{ id: string; kinds?: string[]; kind_bits?: number }>;
    };
    expect(chatBody.data[0].kinds).toEqual(["chat"]);
    expect(chatBody.data[0].kind_bits).toBeUndefined();
    const decisionBody = (await JSON.parse(await buildModelsBody(kv, "decision", undefined, 0))) as {
      data: Array<{ id: string; kinds?: string[] }>;
    };
    expect(decisionBody.data[0].kinds).toEqual(["decisions"]);
  });
});

describe("multi-kind is the explicit chat|decision override", () => {
  it("an override with kind chat|decision is in BOTH ?kind=chat and ?kind=decision", async () => {
    resetRouteCaches();
    const kv = memoryKv();
    await compileTargets(kv, [
      { providerId: "x", modelId: "mixed-model", override: { kind: KIND.CHAT | KIND.DECISION, caps: 0, ctx: 0 } },
    ]);
    const lists = listDiagnostics(storedLists(kv));
    expect(lists.ids.chat).toContain("mixed-model");
    expect(lists.ids.decision).toContain("mixed-model");
    expect(lists.chatOverlap.decision).toContain("mixed-model");

    // Wire shape: `kinds` names both endpoints of the one model.
    const chat = (await JSON.parse(await buildModelsBody(kv, "chat", undefined, 0))) as {
      data: Array<{ id: string; kinds?: string[]; kind_bits?: number }>;
    };
    const entry = chat.data.find((item) => item.id === "mixed-model");
    expect(entry?.kinds?.sort()).toEqual(["chat", "decisions"]);
    expect(entry?.kind_bits).toBe(KIND.CHAT | KIND.DECISION);
    const decision = (await JSON.parse(await buildModelsBody(kv, "decision", undefined, 0))) as {
      data: Array<{ id: string }>;
    };
    expect(decision.data.map((item) => item.id)).toContain("mixed-model");
  });

  it("recompiling a decision-only route as chat|decision refreshes its old decision fragment", async () => {
    resetRouteCaches();
    const kv = memoryKv();
    await compileTargets(kv, [{ providerId: "x", modelId: "clef-omni" }]);
    expect(fragmentKind(JSON.parse(kv.data.get(`${LIST_PREFIX}decision`)!)[0])).toBe(KIND.DECISION);

    await compileTargets(kv, [
      { providerId: "x", modelId: "clef-omni", override: { kind: KIND.CHAT | KIND.DECISION, caps: 0, ctx: 0 } },
    ]);
    const decision = JSON.parse(kv.data.get(`${LIST_PREFIX}decision`)!) as string[];
    // Every list a shared route sits in carries the current kind, so `kinds`
    // disagrees with no membership.
    expect(decision.every((frag) => fragmentKind(frag) === (KIND.CHAT | KIND.DECISION))).toBe(true);
    expect(ids(JSON.parse(kv.data.get(`${LIST_PREFIX}all`)!))).toContain("clef-omni");
  });
});
