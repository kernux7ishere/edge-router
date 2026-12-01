import { describe, expect, it } from "vitest";
import {
  DEFAULT_PROVIDERS_LIST_STATE,
  parseProvidersListState,
  readProvidersListState,
  readProvidersScrollTop,
  writeProvidersListState,
  writeProvidersScrollTop,
  type StorageLike,
} from "../web/src/lib/providersListState";

function memoryStorage(initial: Record<string, string> = {}): StorageLike & {
  data: Map<string, string>;
} {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

describe("providers list state persistence", () => {
  it("returns defaults when nothing was stored", () => {
    const storage = memoryStorage();
    expect(readProvidersListState(storage)).toEqual(DEFAULT_PROVIDERS_LIST_STATE);
  });

  it("round-trips filters through storage", () => {
    const storage = memoryStorage();
    writeProvidersListState(storage, {
      search: "test",
      categoryFilter: "custom",
      statusFilter: "configured",
    });

    expect(readProvidersListState(storage)).toEqual({
      search: "test",
      categoryFilter: "custom",
      statusFilter: "configured",
    });
  });

  it("ignores unknown filters and keeps valid ones", () => {
    const storage = memoryStorage({
      "edge-router:providers:filters:v1": JSON.stringify({
        search: "kh",
        categoryFilter: "bogus",
        statusFilter: "disabled",
      }),
    });

    expect(readProvidersListState(storage)).toEqual({
      search: "kh",
      categoryFilter: "all",
      statusFilter: "disabled",
    });
  });

  it("survives malformed or non-object payloads", () => {
    expect(parseProvidersListState("{not json")).toEqual(DEFAULT_PROVIDERS_LIST_STATE);
    expect(parseProvidersListState("null")).toEqual(DEFAULT_PROVIDERS_LIST_STATE);
    expect(parseProvidersListState(JSON.stringify("custom"))).toEqual(
      DEFAULT_PROVIDERS_LIST_STATE
    );
    expect(parseProvidersListState(JSON.stringify({ search: 42 }))).toEqual(
      DEFAULT_PROVIDERS_LIST_STATE
    );
  });

  it("clamps an over-long search string", () => {
    const state = parseProvidersListState(JSON.stringify({ search: "x".repeat(500) }));
    expect(state.search).toHaveLength(200);
  });

  it("round-trips a positive scroll offset", () => {
    const storage = memoryStorage();
    writeProvidersScrollTop(storage, 812.4);
    expect(readProvidersScrollTop(storage)).toBe(812);
  });

  it("treats missing, invalid and negative offsets as the top of the list", () => {
    expect(readProvidersScrollTop(memoryStorage())).toBe(0);
    expect(readProvidersScrollTop(memoryStorage({ "edge-router:providers:scroll:v1": "abc" }))).toBe(
      0
    );
    expect(
      readProvidersScrollTop(memoryStorage({ "edge-router:providers:scroll:v1": "-50" }))
    ).toBe(0);

    const storage = memoryStorage({ "edge-router:providers:scroll:v1": "400" });
    writeProvidersScrollTop(storage, Number.NaN);
    expect(readProvidersScrollTop(storage)).toBe(0);
  });

  it("never throws when storage itself fails", () => {
    const broken: StorageLike = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("quota");
      },
    };

    expect(readProvidersListState(broken)).toEqual(DEFAULT_PROVIDERS_LIST_STATE);
    expect(readProvidersScrollTop(broken)).toBe(0);
    expect(() => writeProvidersListState(broken, DEFAULT_PROVIDERS_LIST_STATE)).not.toThrow();
    expect(() => writeProvidersScrollTop(broken, 120)).not.toThrow();
  });
});
