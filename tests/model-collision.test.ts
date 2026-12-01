import { describe, expect, it } from "vitest";
import { resolveCandidates } from "@/routing/cascade";
import { getStaticCatalog } from "@/config/modelRegistry";
import { PROVIDER_REGISTRY } from "@/config/providers";
import type { AdminConfig } from "@/admin/store";

function customProviderConfig(id: string, models: string[]): AdminConfig {
  return {
    customProviders: { [id]: { id, name: id, baseUrl: "https://example.test/v1", models } },
  } as unknown as AdminConfig;
}

function builtinProvidersServing(model: string): string[] {
  const out: string[] = [];
  for (const [pId, prov] of Object.entries(PROVIDER_REGISTRY)) {
    const models = prov.models?.length > 0 ? prov.models : getStaticCatalog(pId);
    if (models.includes(model)) out.push(pId);
  }
  return out;
}

/**
 * Regression: a bare model id served by both a custom provider and a built-in
 * provider used to bind to whichever built-in came first in PROVIDER_REGISTRY,
 * silently sending the request to the wrong provider.
 */
describe("bare model id collision", () => {
  it("prefers a custom provider over a colliding built-in", () => {
    // `gpt-6-astra` is listed by the built-in `codex`/`github`/`opencode-zen`
    // providers (via their static catalogs).
    const builtins = builtinProvidersServing("gpt-6-astra");
    expect(builtins.length).toBeGreaterThan(0);

    const { candidates } = resolveCandidates(
      { model: "gpt-6-astra", messages: [] },
      customProviderConfig("coarena", ["gpt-6-astra", "deepseek-v4-1-flash-1017"]),
    );

    expect(candidates.length).toBeGreaterThan(0);
    expect(candidates[0].provider).toBe("coarena");
    for (const b of builtins) expect(candidates.map((c) => c.provider)).toContain(b);
  });

  it("keeps the bare-id behaviour when only one provider serves it", () => {
    const { candidates } = resolveCandidates(
      { model: "deepseek-v4-1-flash-1017", messages: [] },
      customProviderConfig("coarena", ["deepseek-v4-1-flash-1017"]),
    );
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({ provider: "coarena", model: "deepseek-v4-1-flash-1017" });
  });

  it("still resolves unprefixed built-in models when no custom provider matches", () => {
    const { candidates } = resolveCandidates({ model: "deepseek-chat", messages: [] });
    expect(candidates).toHaveLength(1);
    expect(candidates[0].provider).toBe("deepseek");
  });

  it("returns every colliding candidate without dropping providers", () => {
    const { candidates } = resolveCandidates(
      { model: "gpt-6-astra", messages: [] },
      customProviderConfig("coarena", ["gpt-6-astra"]),
    );
    const providers = candidates.map((c) => c.provider);
    expect(new Set(providers).size).toBe(providers.length);
    expect(providers).toContain("coarena");
  });

  it("honours an explicit provider prefix over a colliding bare id", () => {
    const { candidates } = resolveCandidates(
      { model: "coarena/gpt-6-astra", messages: [] },
      customProviderConfig("coarena", ["gpt-6-astra"]),
    );
    expect(candidates).toHaveLength(1);
    expect(candidates[0].provider).toBe("coarena");
  });
});
