// Admin endpoints for Web Search & Web Fetch engine ordering, credentials, and playgrounds.

import {
  FETCH_PROVIDER_ORDER,
  getSearchProviderDefinition,
  isSearchProviderId,
  SEARCH_PROVIDERS,
  SEARCH_PROVIDER_ORDER,
} from "@/config/searchProviders";
import { getProviderCredentials } from "@/routing/keyPool";
import { normalizeSearchOrder } from "@/search/dispatcher";
import { normalizeFetchOrder } from "@/search/fetchCascade";
import type { EnvBindings } from "@/types/provider";
import { maskSecret } from "./auth";
import { readBodyStrict, type AdminRouter } from "./httpHelpers";
import {
  appendProviderKeys,
  getAdminConfig,
  getStoredProviderCredentials,
  mutateAdminConfig,
  type AdminConfig,
  type AdminSearchConfig,
} from "./store";

const LEGACY_SEARCH_KEY_FIELDS: ReadonlyArray<{ id: string; field: keyof AdminSearchConfig }> = [
  { id: "serper", field: "serperApiKey" },
  { id: "brave", field: "braveApiKey" },
  { id: "tavily", field: "tavilyApiKey" },
  { id: "firecrawl", field: "firecrawlApiKey" },
  { id: "exa", field: "exaApiKey" },
  { id: "context7", field: "context7ApiKey" },
  { id: "linkup", field: "linkupApiKey" },
  { id: "searchapi", field: "searchapiApiKey" },
  { id: "ydc", field: "ydcApiKey" },
];

async function formatSearchConfigResponse(
  env: EnvBindings,
  cfg: AdminConfig,
): Promise<Record<string, unknown>> {
  const payload: Record<string, unknown> = {
    engine: cfg.searchConfig.activeProvider || "auto",
    activeProvider: cfg.searchConfig.activeProvider || "auto",
    searchOrder: normalizeSearchOrder(cfg.searchConfig.searchOrder),
    disabledSearchProviders: (cfg.searchConfig.disabledSearchProviders ?? []).filter((id) =>
      SEARCH_PROVIDER_ORDER.includes(id),
    ),
    fetchOrder: normalizeFetchOrder(cfg.searchConfig.fetchOrder),
    disabledFetchProviders: (cfg.searchConfig.disabledFetchProviders ?? []).filter((id) =>
      FETCH_PROVIDER_ORDER.includes(id as "jina-reader" | "firecrawl"),
    ),
    searxngUrl: cfg.providerBaseUrls?.searxng || cfg.searchConfig.searxngUrl || "",
  };

  for (const { id, field } of LEGACY_SEARCH_KEY_FIELDS) {
    const stored = await getStoredProviderCredentials(env, id);
    const activeKey = stored.find((cred) => cred.enabled !== false)?.apiKey;
    payload[field] = maskSecret(activeKey || String(cfg.searchConfig?.[field] || ""));
  }
  return payload;
}

export function registerSearchRoutes(router: AdminRouter): void {
  router.get("/search/config", async (c) => {
    const cfg = await getAdminConfig(c.env);
    const activeProvider = cfg.searchConfig?.activeProvider || "auto";
    const requested = (c.req.query("provider") || "").trim().toLowerCase();
    const exampleProvider = isSearchProviderId(requested) ? requested : activeProvider;
    const sampleEngine = exampleProvider === "auto" ? "tavily" : exampleProvider;

    const engines = Object.values(SEARCH_PROVIDERS).map((def) => ({
      id: def.id,
      name: def.name,
      category: def.category,
      roles: def.roles,
      description: def.description,
      requiresKey: def.requiresKey,
      website: def.website,
      apiKeyUrl: def.apiKeyUrl,
      notice: def.notice,
      isActive: activeProvider === def.id,
    }));

    const origin = new URL(c.req.url).origin;
    const searchOrder = normalizeSearchOrder(cfg.searchConfig?.searchOrder);
    const fetchOrder = normalizeFetchOrder(cfg.searchConfig?.fetchOrder);
    const fetchTarget = FETCH_PROVIDER_ORDER.includes(requested as "jina-reader" | "firecrawl")
      ? requested
      : fetchOrder[0] || "jina-reader";

    return c.json({
      ok: true,
      activeProvider,
      order: searchOrder,
      fetchOrder,
      disabledSearchProviders: cfg.searchConfig?.disabledSearchProviders ?? [],
      disabledFetchProviders: cfg.searchConfig?.disabledFetchProviders ?? [],
      engines,
      example: {
        endpoint: `${origin}/v1/search`,
        method: "POST",
        request: {
          provider: exampleProvider,
          query: "cloudflare workers limits",
          limit: 5,
        },
        curl: [
          `curl -sS ${origin}/v1/search \\`,
          '  -H "Authorization: Bearer $EDGEROUTER_KEY" \\',
          '  -H "Content-Type: application/json" \\',
          `  -d '${JSON.stringify({ provider: exampleProvider, query: "cloudflare workers limits", limit: 5 })}'`,
        ].join("\n"),
        sampleResponse: {
          query: "cloudflare workers limits",
          provider: sampleEngine,
          took_ms: 412,
          total_results: 1,
          results: [
            {
              title: "Limits · Cloudflare Workers docs",
              url: "https://developers.cloudflare.com/workers/platform/limits/",
              content: "Workers plans differ in CPU time, memory, subrequests…",
              engine: sampleEngine,
            },
          ],
        },
      },
      fetchExample: {
        endpoint: `${origin}/v1/web/fetch`,
        method: "POST",
        request: { provider: fetchTarget, url: "https://example.com" },
        curl: [
          `curl -sS ${origin}/v1/web/fetch \\`,
          '  -H "Authorization: Bearer $EDGEROUTER_KEY" \\',
          '  -H "Content-Type: application/json" \\',
          `  -d '${JSON.stringify({ provider: fetchTarget, url: "https://example.com" })}'`,
        ].join("\n"),
      },
    });
  });

  router.get("/search", async (c) => {
    const cfg = await getAdminConfig(c.env);
    return c.json({
      ok: true,
      searchConfig: await formatSearchConfigResponse(c.env, cfg),
      hasTavilyEnv: Boolean(c.env.TAVILY_API_KEYS),
    });
  });

  router.post("/search", async (c) => {
    const parsed = await readBodyStrict(c);
    if (!parsed.ok) return parsed.response;
    const body = parsed.body as Record<string, unknown>;
    const activeProvider =
      typeof body.engine === "string"
        ? body.engine
        : typeof body.activeProvider === "string"
          ? body.activeProvider
          : undefined;

    const activating = activeProvider && activeProvider !== "auto" ? activeProvider : "";
    if (activating) {
      const def = getSearchProviderDefinition(activating);
      if (!def) {
        return c.json({ ok: false, error: `Unknown search engine "${activating}"` }, 400);
      }
      if (def.requiresKey) {
        const keyRoute = LEGACY_SEARCH_KEY_FIELDS.find((r) => r.id === def.id);
        const incoming = keyRoute ? body[keyRoute.field] : undefined;
        const postedKey =
          typeof incoming === "string" && incoming.trim() && !incoming.includes("****");
        if (!postedKey) {
          const creds = await getProviderCredentials(c.env, def.id).catch(() => []);
          if (creds.length === 0) {
            return c.json(
              {
                ok: false,
                error: `Add a connection (API key) for ${def.name} before making it the active search engine.`,
              },
              400,
            );
          }
        }
      }
    }

    await mutateAdminConfig(c.env, (draft) => {
      const next: AdminSearchConfig = {
        ...draft.searchConfig,
        activeProvider: (activeProvider ||
          (Array.isArray(body.searchOrder) ? "auto" : draft.searchConfig?.activeProvider) ||
          "auto") as AdminSearchConfig["activeProvider"],
      };
      if (Array.isArray(body.searchOrder)) {
        next.searchOrder = normalizeSearchOrder(body.searchOrder.map(String));
      }
      if (Array.isArray(body.disabledSearchProviders)) {
        next.disabledSearchProviders = Array.from(
          new Set(
            body.disabledSearchProviders
              .map((id) => String(id || "").trim().toLowerCase())
              .filter((id) => SEARCH_PROVIDER_ORDER.includes(id)),
          ),
        );
      }
      if (Array.isArray(body.fetchOrder)) {
        next.fetchOrder = normalizeFetchOrder(body.fetchOrder.map(String));
      }
      if (Array.isArray(body.disabledFetchProviders)) {
        next.disabledFetchProviders = Array.from(
          new Set(
            body.disabledFetchProviders
              .map((id) => String(id || "").trim().toLowerCase())
              .filter((id) => FETCH_PROVIDER_ORDER.includes(id as "jina-reader" | "firecrawl")),
          ),
        );
      }
      draft.searchConfig = next;

      if (typeof body.searxngUrl === "string") {
        if (!draft.providerBaseUrls) draft.providerBaseUrls = {};
        const trimmed = body.searxngUrl.trim();
        if (trimmed) draft.providerBaseUrls.searxng = trimmed;
        else delete draft.providerBaseUrls.searxng;
        draft.searchConfig.searxngUrl = "";
      }
    });

    for (const { id, field } of LEGACY_SEARCH_KEY_FIELDS) {
      const incoming = body[field];
      if (typeof incoming !== "string") continue;
      const trimmed = incoming.trim();
      if (!trimmed || trimmed.includes("****")) continue;
      await appendProviderKeys(c.env, id, [trimmed]);
    }

    const updated = await getAdminConfig(c.env);
    return c.json({ ok: true, searchConfig: await formatSearchConfigResponse(c.env, updated) });
  });

  router.post("/search/test", async (c) => {
    const { dispatchSearch } = await import("@/search/dispatcher");
    const parsed = await readBodyStrict(c, { allowEmpty: true });
    if (!parsed.ok) return parsed.response;
    const body = parsed.body as { query?: string; provider?: string };
    if (!body.query) return c.json({ error: "query is required" }, 400);
    try {
      const res = await dispatchSearch({ query: body.query, provider: body.provider as any }, c.env);
      return c.json({
        ok: true,
        engine: res.provider,
        took_ms: res.took_ms,
        results: res.results || [],
        total_results: res.total_results,
      });
    } catch (err: unknown) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  router.post("/fetch/test", async (c) => {
    const { resolveFetchProviders, dispatchFetchCascade } = await import("@/search/fetchCascade");
    const parsed = await readBodyStrict(c, { allowEmpty: true });
    if (!parsed.ok) return parsed.response;
    const body = parsed.body as { url?: string; provider?: string };
    const targetUrl = String(body.url || "").trim();
    if (!targetUrl) return c.json({ ok: false, error: "url is required" }, 400);
    try {
      const startedAt = Date.now();
      const cfg = await getAdminConfig(c.env);
      const { enabled, unusable } = await resolveFetchProviders(c.env, cfg);
      const targets =
        body.provider && FETCH_PROVIDER_ORDER.includes(body.provider as "jina-reader" | "firecrawl")
          ? [body.provider as "jina-reader" | "firecrawl"]
          : enabled;
      if (targets.length === 0) {
        const notes = unusable.map((u) => `${u.id} (${u.reason})`).join(", ");
        return c.json(
          {
            ok: false,
            error: `No enabled fetch providers available.${notes ? ` (${notes})` : ""}`,
          },
          400,
        );
      }
      const res = await dispatchFetchCascade(c.env, cfg, targetUrl, targets, body.provider);
      return c.json({
        ok: true,
        provider: res.provider,
        took_ms: Date.now() - startedAt,
        title: res.response.title,
        url: res.response.url,
        content: res.response.content,
      });
    } catch (err: unknown) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });
}
