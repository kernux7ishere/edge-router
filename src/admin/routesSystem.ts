// Admin endpoints for Antigravity OAuth config, KV master token, gateway settings,
// usage summaries, circuit breakers, and connection quotas.

import { PROVIDER_REGISTRY } from "@/config/providers";
import { normalizeProviderId } from "@/config/providerAliases";
import { isValidProxyUrl } from "@/config/upstreamProxy";
import { getCircuitStatus, resetCircuit } from "@/routing/circuitBreaker";
import {
  flushPendingUsage,
  getAllUsageSummaries,
  getUsageSummary,
  inspectUsage,
} from "@/routing/costTracker";
import { maskSecret } from "./auth";
import { readBodyStrict, type AdminRouter } from "./httpHelpers";
import { fetchConnectionQuotaCached, listAndProbeQuotas } from "./quotaTracker";
import {
  getAdminConfig,
  getAdminConfigShared,
  getAntigravityOAuthCredentials,
  mutateAdminConfig,
  type GatewaySettings,
} from "./store";

const ALLOWED_STRATEGIES = new Set([
  "priority",
  "round-robin",
  "p2c",
  "lowest-cost",
  "random",
  "auto-combo",
]);

const GATEWAY_OUTPUT_STYLES = new Set([
  "none",
  "concise",
  "yagni",
  "ponytail",
  "action-first",
]);

export function registerSystemRoutes(router: AdminRouter): void {
  // --- Antigravity OAuth status & configuration ---
  router.get("/antigravity/status", async (c) => {
    const { listAntigravityAccounts } = await import("@/oauth/antigravity");
    const [{ clientId, isConfigured }, accounts] = await Promise.all([
      getAntigravityOAuthCredentials(c.env),
      listAntigravityAccounts(c.env, { persist: false }),
    ]);
    return c.json({
      ok: true,
      isConfigured,
      hasClientId: Boolean(clientId),
      maskedClientId: maskSecret(clientId),
      hasTokens: accounts.length > 0,
      accountCount: accounts.length,
      accounts,
    });
  });

  router.delete("/antigravity/accounts", async (c) => {
    const { removeAntigravityAccounts } = await import("@/oauth/antigravity");
    const parsed = await readBodyStrict(c, { allowEmpty: true });
    if (!parsed.ok) return parsed.response;

    const body = parsed.body as { index?: number; id?: string; all?: boolean };
    const qIndex = c.req.query("index");
    const qId = c.req.query("id");
    const qAll = c.req.query("all");

    const index =
      typeof body.index === "number"
        ? body.index
        : qIndex !== undefined && qIndex !== "" && !Number.isNaN(Number(qIndex))
          ? Number(qIndex)
          : undefined;
    const id = body.id?.trim() || qId?.trim() || undefined;
    const all = body.all === true || qAll === "1" || qAll === "true";

    if (!all && index === undefined && !id) {
      return c.json(
        { error: { message: "Provide id, index, or all=true", type: "validation" } },
        400,
      );
    }

    const primary = await removeAntigravityAccounts(c.env, { index, id, all });
    if (!all && primary.removed === 0) {
      const candidates = id
        ? Array.from(new Set(id.split(",").map((s) => s.trim()).filter(Boolean)))
        : [];
      for (const candidate of candidates) {
        const retry = await removeAntigravityAccounts(c.env, { id: candidate, all: false });
        if (retry.removed > 0) {
          return c.json({
            ok: true,
            removed: retry.removed,
            accountCount: retry.accounts.length,
            accounts: retry.accounts,
            message: "Antigravity account removed.",
          });
        }
      }
      for (const candidate of candidates) {
        const match = /^idx_(\d+)$/.exec(candidate);
        if (!match) continue;
        const retry = await removeAntigravityAccounts(c.env, {
          index: Number(match[1]),
          all: false,
        });
        if (retry.removed > 0) {
          return c.json({
            ok: true,
            removed: retry.removed,
            accountCount: retry.accounts.length,
            accounts: retry.accounts,
            message: "Antigravity account removed.",
          });
        }
      }
      return c.json(
        { error: { message: "Antigravity account not found", type: "not_found" } },
        404,
      );
    }

    return c.json({
      ok: true,
      removed: primary.removed,
      accountCount: primary.accounts.length,
      accounts: primary.accounts,
      message: all ? "All Antigravity accounts removed." : "Antigravity account removed.",
    });
  });

  router.post("/antigravity/config", async (c) => {
    const parsed = await readBodyStrict(c);
    if (!parsed.ok) return parsed.response;
    const { clientId: rawId, clientSecret: rawSecret } = parsed.body as {
      clientId?: string;
      clientSecret?: string;
    };
    const clientId = rawId?.trim();
    const clientSecret = rawSecret?.trim();
    if (!clientId || !clientSecret) {
      return c.json(
        { error: { message: "Client ID and Client Secret are required", type: "validation" } },
        400,
      );
    }
    const cfg = await mutateAdminConfig(c.env, (draft) => {
      draft.antigravityConfig = { clientId, clientSecret, updatedAt: new Date().toISOString() };
    });
    return c.json({
      ok: true,
      message: "Credentials saved to KV OMNI_KEYS.",
      configuredAt: cfg.antigravityConfig?.updatedAt,
    });
  });

  // --- KV-persisted master AUTH_TOKEN ---
  router.get("/settings/auth-token", async (c) => {
    const cfg = await getAdminConfig(c.env);
    const hasCustomToken = Boolean(cfg.authToken?.trim());
    return c.json({
      ok: true,
      hasCustomToken,
      preview: hasCustomToken ? maskSecret(cfg.authToken!) : null,
    });
  });

  router.put("/settings/auth-token", async (c) => {
    const parsed = await readBodyStrict(c);
    if (!parsed.ok) return parsed.response;
    const token = String((parsed.body as { token?: string }).token ?? "").trim();
    if (token.length < 4) {
      return c.json(
        { error: { message: "Token must be at least 4 characters long.", type: "validation" } },
        400,
      );
    }
    await mutateAdminConfig(c.env, (draft) => {
      draft.authToken = token;
    });
    return c.json({ ok: true, preview: maskSecret(token) });
  });

  router.delete("/settings/auth-token", async (c) => {
    await mutateAdminConfig(c.env, (draft) => {
      delete draft.authToken;
    });
    return c.json({
      ok: true,
      message: "Custom KV token removed. Falling back to Worker env AUTH_TOKEN.",
    });
  });

  // --- Gateway runtime settings ---
  router.get("/settings", async (c) => {
    const cfg = await getAdminConfig(c.env);
    const gs = cfg.gatewaySettings ?? {};
    return c.json({
      ok: true,
      settings: {
        defaultRoutingStrategy:
          gs.defaultRoutingStrategy || c.env.DEFAULT_ROUTING_STRATEGY || "priority",
        defaultOutputStyle: gs.defaultOutputStyle || c.env.DEFAULT_OUTPUT_STYLE || "none",
        enableModalityBridge: gs.enableModalityBridge ?? c.env.ENABLE_MODALITY_BRIDGE !== "false",
        enableContextCompression:
          gs.enableContextCompression ?? c.env.ENABLE_CONTEXT_COMPRESSION !== "false",
        enableJinaReader: gs.enableJinaReader ?? c.env.ENABLE_JINA_READER !== "false",
        enableMcpServer: gs.enableMcpServer ?? c.env.ENABLE_MCP_SERVER === "true",
        enableQuotaSharing: gs.enableQuotaSharing ?? c.env.ENABLE_QUOTA_SHARING === "true",
        enableCircuitBreaker: gs.enableCircuitBreaker ?? true,
        disabledCircuitProviders: gs.disabledCircuitProviders ?? [],
        proxyRelayUrl: gs.proxyRelayUrl ?? "",
      },
    });
  });

  router.patch("/settings", async (c) => {
    const parsed = await readBodyStrict(c);
    if (!parsed.ok) return parsed.response;
    const body = parsed.body as Partial<GatewaySettings>;

    if (body.defaultRoutingStrategy !== undefined) {
      const strategy = String(body.defaultRoutingStrategy || "").trim();
      if (!ALLOWED_STRATEGIES.has(strategy)) {
        return c.json(
          {
            error: {
              message: `defaultRoutingStrategy must be one of: ${[...ALLOWED_STRATEGIES].join(", ")}.`,
              type: "validation",
            },
          },
          400,
        );
      }
    }

    if (body.defaultOutputStyle !== undefined) {
      const style = String(body.defaultOutputStyle ?? "").trim();
      if (!GATEWAY_OUTPUT_STYLES.has(style)) {
        return c.json(
          {
            error: {
              message: `defaultOutputStyle must be one of: ${[...GATEWAY_OUTPUT_STYLES].join(", ")}.`,
              type: "validation",
            },
          },
          400,
        );
      }
    }

    if (body.proxyRelayUrl !== undefined && body.proxyRelayUrl !== null) {
      if (typeof body.proxyRelayUrl !== "string") {
        return c.json(
          { error: { message: "proxyRelayUrl must be a string.", type: "validation" } },
          400,
        );
      }
      const relay = body.proxyRelayUrl.trim();
      if (relay && !isValidProxyUrl(relay)) {
        return c.json(
          {
            error: {
              message:
                "Invalid relay URL. Use the Node relay endpoint, e.g. https://relay.example.com/?url={url}",
              type: "validation",
            },
          },
          400,
        );
      }
    }

    if (
      body.disabledCircuitProviders !== undefined &&
      !Array.isArray(body.disabledCircuitProviders)
    ) {
      return c.json(
        {
          error: {
            message: "disabledCircuitProviders must be an array of provider ids.",
            type: "validation",
          },
        },
        400,
      );
    }

    const cfg = await mutateAdminConfig(c.env, (draft) => {
      draft.gatewaySettings = {
        ...(draft.gatewaySettings ?? {}),
        ...(body.defaultRoutingStrategy !== undefined
          ? { defaultRoutingStrategy: String(body.defaultRoutingStrategy).trim() }
          : {}),
        ...(body.defaultOutputStyle !== undefined
          ? { defaultOutputStyle: String(body.defaultOutputStyle).trim() }
          : {}),
        ...(typeof body.enableModalityBridge === "boolean"
          ? { enableModalityBridge: body.enableModalityBridge }
          : {}),
        ...(typeof body.enableContextCompression === "boolean"
          ? { enableContextCompression: body.enableContextCompression }
          : {}),
        ...(typeof body.enableJinaReader === "boolean"
          ? { enableJinaReader: body.enableJinaReader }
          : {}),
        ...(typeof body.enableMcpServer === "boolean"
          ? { enableMcpServer: body.enableMcpServer }
          : {}),
        ...(typeof body.enableQuotaSharing === "boolean"
          ? { enableQuotaSharing: body.enableQuotaSharing }
          : {}),
        ...(typeof body.enableCircuitBreaker === "boolean"
          ? { enableCircuitBreaker: body.enableCircuitBreaker }
          : {}),
        ...(Array.isArray(body.disabledCircuitProviders)
          ? {
              disabledCircuitProviders: body.disabledCircuitProviders.map((p) =>
                normalizeProviderId(p),
              ),
            }
          : {}),
        ...(typeof body.proxyRelayUrl === "string"
          ? { proxyRelayUrl: body.proxyRelayUrl.trim() }
          : {}),
      };
    });
    return c.json({ ok: true, settings: cfg.gatewaySettings });
  });

  // --- Usage accounting ---
  router.get("/usage", async (c) => {
    await flushPendingUsage(c.env).catch(() => {});
    const cfg = await getAdminConfigShared(c.env);
    const principals = [
      { id: "master", name: "Master Token" },
      ...Object.entries(cfg.virtualKeys ?? {}).map(([id, vk]) => ({
        id: vk.id || id,
        name: vk.name || id,
      })),
    ];

    let batched: Map<string, { daily: any; monthly: any }> | null = null;
    if (c.env.USAGE_DB ?? c.env.DB) {
      batched = await getAllUsageSummaries(
        c.env,
        principals.map((p) => p.id),
      ).catch(() => null);
    }

    const summaries = await Promise.all(
      principals.map(async (p) => {
        try {
          const usage = batched?.get(p.id) ?? (await getUsageSummary(c.env, p.id));
          return {
            id: p.id,
            name: p.name,
            keyPreview: p.id === "master" ? "master" : maskSecret(p.id),
            ...usage,
          };
        } catch (err) {
          return {
            id: p.id,
            name: p.name,
            keyPreview: p.id === "master" ? "master" : maskSecret(p.id),
            daily: null,
            monthly: null,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }),
    );
    return c.json({ ok: true, summaries });
  });

  router.get("/usage/:keyId", async (c) => {
    await flushPendingUsage(c.env).catch(() => {});
    const keyId = c.req.param("keyId");
    if (c.req.query("debug")) {
      const detail = await inspectUsage(c.env, keyId);
      const summary = await getUsageSummary(c.env, keyId);
      return c.json({ keyId, debug: true, detail, summary }, 200, { "Cache-Control": "no-store" });
    }
    const usage = await getUsageSummary(c.env, keyId);
    return c.json({ keyId, ...usage });
  });

  // --- Circuit breakers ---
  router.get("/circuits", async (c) => {
    const cfg = await getAdminConfig(c.env);
    const globalEnabled = cfg.gatewaySettings?.enableCircuitBreaker !== false;
    const disabled = new Set(cfg.gatewaySettings?.disabledCircuitProviders ?? []);
    const allProviders = Array.from(
      new Set([...Object.keys(PROVIDER_REGISTRY), ...Object.keys(cfg.customProviders ?? {})]),
    );
    const circuits = await Promise.all(
      allProviders.map(async (provider) => ({
        provider,
        enabled: globalEnabled && !disabled.has(provider),
        ...(await getCircuitStatus(c.env, provider)),
      })),
    );
    return c.json({ ok: true, globalEnabled, circuits });
  });

  router.post("/circuits/toggle", async (c) => {
    const parsed = await readBodyStrict(c, { allowEmpty: true });
    if (!parsed.ok) return parsed.response;
    const body = parsed.body as { enabled?: boolean };
    const before = await getAdminConfig(c.env);
    const wasEnabled = before.gatewaySettings?.enableCircuitBreaker !== false;

    const cfg = await mutateAdminConfig(c.env, (draft) => {
      const current = draft.gatewaySettings?.enableCircuitBreaker !== false;
      const next = typeof body.enabled === "boolean" ? body.enabled : !current;
      draft.gatewaySettings = { ...(draft.gatewaySettings ?? {}), enableCircuitBreaker: next };
    });

    const globalEnabled = cfg.gatewaySettings?.enableCircuitBreaker !== false;
    if (globalEnabled && !wasEnabled) {
      const allProviders = Array.from(
        new Set([...Object.keys(PROVIDER_REGISTRY), ...Object.keys(cfg.customProviders ?? {})]),
      );
      await Promise.allSettled(allProviders.map((p) => resetCircuit(c.env, p)));
    }
    return c.json({ ok: true, globalEnabled });
  });

  router.post("/circuits/:provider/toggle", async (c) => {
    const provider = normalizeProviderId(c.req.param("provider"));
    const parsed = await readBodyStrict(c);
    if (!parsed.ok) return parsed.response;
    const body = parsed.body as { enabled?: boolean };

    const cfg = await mutateAdminConfig(c.env, (draft) => {
      const disabled = new Set(draft.gatewaySettings?.disabledCircuitProviders ?? []);
      const currentlyEnabled = !disabled.has(provider);
      const next = typeof body.enabled === "boolean" ? body.enabled : !currentlyEnabled;
      if (next) disabled.delete(provider);
      else disabled.add(provider);
      draft.gatewaySettings = {
        ...(draft.gatewaySettings ?? {}),
        disabledCircuitProviders: Array.from(disabled),
      };
    });

    const disabled = new Set(cfg.gatewaySettings?.disabledCircuitProviders ?? []);
    const enabled = cfg.gatewaySettings?.enableCircuitBreaker !== false && !disabled.has(provider);
    if (!enabled) await resetCircuit(c.env, provider);
    return c.json({ ok: true, provider, enabled, ...(await getCircuitStatus(c.env, provider)) });
  });

  router.post("/circuits/:provider/reset", async (c) => {
    const provider = normalizeProviderId(c.req.param("provider"));
    await resetCircuit(c.env, provider);
    return c.json({ ok: true, provider, ...(await getCircuitStatus(c.env, provider)) });
  });

  // --- Quota probing ---
  router.get("/quotas", async (c) => {
    const result = await listAndProbeQuotas(c.env, { concurrency: 4, deadlineMs: 12_000 });
    return c.json({
      ok: true,
      connections: result.connections,
      unsupported: result.unsupported,
      timedOut: result.timedOut,
    });
  });

  router.post("/quotas/fetch", async (c) => {
    const parsed = await readBodyStrict(c);
    if (!parsed.ok) return parsed.response;
    const body = parsed.body as {
      provider?: string;
      index?: number;
      id?: string;
      refresh?: boolean;
    };
    const provider = body.provider?.trim();
    if (!provider) {
      return c.json({ error: { message: "provider is required", type: "validation" } }, 400);
    }
    const result = await fetchConnectionQuotaCached(
      c.env,
      provider,
      { index: body.index, id: body.id },
      { force: body.refresh === true },
    );
    return c.json({ ok: true, ...result });
  });
}
