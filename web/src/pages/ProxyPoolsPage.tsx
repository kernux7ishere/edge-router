import { useCallback, useEffect, useMemo, useState } from "react";
import { apiFetch, type ProxyPool, type ProxyPoolEntry } from "@web/lib/api";
import { useI18n } from "@web/i18n";
import { eventValue, type InputChangeEvent } from "@web/lib/formEvents";
import { useToast } from "@web/lib/toast";
import Card from "@web/components/ui/Card";
import Button from "@web/components/ui/Button";
import Input from "@web/components/ui/Input";
import Badge from "@web/components/ui/Badge";
import Toggle from "@web/components/ui/Toggle";
import Modal, { ConfirmModal } from "@web/components/ui/Modal";

type ProbeResult = { okProbe: boolean; ip?: string; latencyMs?: number; error?: string };
type DraftEntry = ProxyPoolEntry & {
  /**
   * A saved entry whose URL is shown masked and read-only (P2-22). It is
   * sent back as the stored value *only* while untouched; `changeUrl` clears
   * the field so the admin types the full new URL.
   */
  locked?: boolean;
  changeUrl?: boolean;
};
type PoolDraft = { id?: string; name: string; enabled: boolean; entries: DraftEntry[]; relayUrl: string };

const blankDraft = (): PoolDraft => ({ name: "", enabled: true, entries: [], relayUrl: "" });
// An empty draft row is a slot for the admin to type into, never an entry: only
// `savePool` (which drops empty URLs) turns rows into saved proxies.
const newEntry = (): DraftEntry => ({
  id: crypto.randomUUID().replace(/-/g, "").slice(0, 10),
  url: "",
  label: "",
  enabled: true,
});

/** Redacts `scheme://user:password@` so a proxy URL is never rendered as a password left in plaintext. */
export function maskProxyUrl(url: string): string {
  const value = (url || "").trim();
  try {
    const parsed = new URL(value);
    if (!parsed.username && !parsed.password) return value;
    const credentials = parsed.username ? `${encodeURIComponent(parsed.username)}:••••` : "••••";
    return `${parsed.protocol}//${credentials}@${parsed.host}`;
  } catch {
    return value.replace(/:\/\/([^/@]+)@/, "://••••@");
  }
}

export function hostOf(value: string): string {
  try {
    const url = new URL(value);
    return `${url.protocol.replace(":", "")}://${url.hostname}${url.port ? `:${url.port}` : ""}`;
  } catch {
    return value;
  }
}

export default function ProxyPoolsPage() {
  const { t } = useI18n();
  const { notify } = useToast();
  const [pools, setPools] = useState<ProxyPool[]>([]);
  const [relayUrl, setRelayUrl] = useState("");
  const [relayDraft, setRelayDraft] = useState("");
  const [loading, setLoading] = useState(true);
  /** P1-20: a failed load is an error state, not "you have no pools". */
  const [loadError, setLoadError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ProxyPool | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [savingRelay, setSavingRelay] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [draft, setDraft] = useState<PoolDraft>(blankDraft());
  const [batchText, setBatchText] = useState("");
  const [savingPool, setSavingPool] = useState(false);
  const [filter, setFilter] = useState<"all" | "active" | "disabled">("all");
  const [probeResults, setProbeResults] = useState<Record<string, ProbeResult>>({});
  const [probing, setProbing] = useState<string | null>(null);
  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const result = await apiFetch<{ pools: ProxyPool[]; relayUrl: string }>("/api/admin/proxy-pools");
      setPools(result.pools || []);
      setRelayUrl(result.relayUrl || "");
      setRelayDraft(result.relayUrl || "");
    } catch (err: any) {
      setLoadError(err.message || "Failed to load proxy pools");
      notify("error", err.message || "Failed to load proxy pools");
    } finally {
      setLoading(false);
    }
  }, [notify]);

  useEffect(() => {
    void load();
  }, [load]);

  const filteredPools = useMemo(() => {
    if (filter === "active") return pools.filter((pool) => pool.enabled);
    if (filter === "disabled") return pools.filter((pool) => !pool.enabled);
    return pools;
  }, [filter, pools]);

  const openCreate = () => {
    setDraft({ ...blankDraft(), entries: [newEntry()] });
    setBatchText("");
    setModalOpen(true);
  };

  const openEdit = (pool: ProxyPool) => {
    setDraft({
      id: pool.id,
      name: pool.name,
      enabled: pool.enabled,
      // A saved entry shows its masked URL read-only until the admin asks to
      // change it: the modal must never present credentials it does not have.
      entries: pool.entries.map((entry) => ({ ...entry, locked: true, changeUrl: false })),
      relayUrl: pool.relayUrl || "",
    });
    setBatchText("");
    setModalOpen(true);
  };

  const updateEntry = (id: string, patch: Partial<DraftEntry>) => {
    setDraft((current) => ({
      ...current,
      entries: current.entries.map((entry) => entry.id === id ? { ...entry, ...patch } : entry),
    }));
  };

  const importBatch = () => {
    const lines = batchText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (lines.length === 0) return;
    const imported: ProxyPoolEntry[] = [];
    for (const line of lines) {
      // Accept one proxy URL per line, optionally followed by a label after a
      // comma; a blank URL is skipped instead of becoming a nameless row.
      const comma = line.indexOf(",");
      const url = (comma >= 0 ? line.slice(0, comma) : line).trim();
      if (!url) continue;
      const label = comma >= 0 ? line.slice(comma + 1).trim() : "";
      imported.push({ ...newEntry(), url, label: label || `Proxy ${imported.length + 1}` });
    }
    if (imported.length === 0) {
      notify("warning", t("proxyPools.nothingImported"));
      return;
    }
    // Drop existing empty placeholder rows: the imported proxies replace them.
    setDraft((current) => ({
      ...current,
      entries: [...current.entries.filter((entry) => entry.url.trim()), ...imported],
    }));
    setBatchText("");
    notify("success", t("proxyPools.imported", { count: imported.length }));
  };

  const savePool = async () => {
    // `urlChanged` comes from the explicit "Change" action, never from the
    // content of the field: an untouched masked URL is sent once so the
    // server keeps the stored value, and a cleared field can never wipe it.
    const entries = draft.entries
      .filter((entry) => entry.locked || entry.url.trim())
      .map((entry) => {
        if (entry.locked) return { id: entry.id, url: entry.url, label: entry.label, enabled: entry.enabled };
        return { id: entry.id, url: entry.url.trim(), label: entry.label, enabled: entry.enabled };
      });
    if (!draft.name.trim()) {
      notify("error", t("proxyPools.nameRequired"));
      return;
    }
    // A pool without a proxy would silently fall back to every assigned
    // provider's direct egress: require at least one real URL.
    if (entries.length === 0) {
      notify("warning", t("proxyPools.noEntries"));
      return;
    }
    setSavingPool(true);
    try {
      const body = JSON.stringify({ name: draft.name, enabled: draft.enabled, entries, relayUrl: draft.relayUrl.trim() });
      if (draft.id) {
        await apiFetch(`/api/admin/proxy-pools/${encodeURIComponent(draft.id)}`, { method: "PUT", body });
      } else {
        await apiFetch("/api/admin/proxy-pools", { method: "POST", body });
      }
      notify("success", draft.id ? "Proxy pool updated" : "Proxy pool created");
      setModalOpen(false);
      await load();
    } catch (err: any) {
      notify("error", err.message || "Failed to save proxy pool");
    } finally {
      setSavingPool(false);
    }
  };

  const saveRelay = async () => {
    setSavingRelay(true);
    try {
      const result = await apiFetch<{ relayUrl: string }>("/api/admin/proxy-relay", {
        method: "POST",
        body: JSON.stringify({ relayUrl: relayDraft.trim() }),
      });
      setRelayUrl(result.relayUrl || "");
      setRelayDraft(result.relayUrl || "");
      notify("success", result.relayUrl ? "Proxy relay URL saved" : "Proxy relay disabled");
    } catch (err: any) {
      notify("error", err.message || "Failed to save relay URL");
    } finally {
      setSavingRelay(false);
    }
  };

  const togglePool = async (pool: ProxyPool) => {
    try {
      const result = await apiFetch<{ pool: ProxyPool }>(`/api/admin/proxy-pools/${encodeURIComponent(pool.id)}/toggle`, {
        method: "POST",
        body: JSON.stringify({ enabled: !pool.enabled }),
      });
      setPools((current) => current.map((item) => item.id === pool.id ? result.pool : item));
    } catch (err: any) {
      notify("error", err.message || "Failed to toggle proxy pool");
    }
  };

  // P2-27: use the shared ConfirmModal like every other destructive action.
  const deletePool = async () => {
    const pool = deleteTarget;
    if (!pool) return;
    setDeleting(true);
    try {
      await apiFetch(`/api/admin/proxy-pools/${encodeURIComponent(pool.id)}`, { method: "DELETE" });
      setPools((current) => current.filter((item) => item.id !== pool.id));
      setDeleteTarget(null);
      notify("success", "Proxy pool deleted");
    } catch (err: any) {
      notify("error", err.message || "Failed to delete proxy pool");
    } finally {
      setDeleting(false);
    }
  };

  const probePool = async (pool: ProxyPool, entry?: ProxyPoolEntry) => {
    const key = `${pool.id}:${entry?.id || "first"}`;
    setProbing(key);
    try {
      const result = await apiFetch<ProbeResult>(`/api/admin/proxy-pools/${encodeURIComponent(pool.id)}/probe`, {
        method: "POST",
        body: JSON.stringify({ entryId: entry?.id }),
      });
      setProbeResults((current) => ({ ...current, [key]: result }));
      notify(result.okProbe ? "success" : "error", result.okProbe
        ? `Proxy connected${result.ip ? ` — ${result.ip}` : ""}${result.latencyMs ? ` (${result.latencyMs} ms)` : ""}`
        : result.error || "Proxy test failed");
    } catch (err: any) {
      notify("error", err.message || "Proxy test failed");
    } finally {
      setProbing(null);
    }
  };

  const removePoolEntry = (id: string) => {
    setDraft((current) => ({ ...current, entries: current.entries.filter((entry) => entry.id !== id) }));
  };

  const activeCount = pools.filter((pool) => pool.enabled).length;
  const totalEntries = pools.reduce((sum, pool) => sum + pool.entries.length, 0);

  return (
    <div className="max-w-6xl mx-auto p-4 md:p-8 flex flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-text-main">{t("page.proxyPools.title")}</h1>
          <p className="text-sm text-text-muted mt-1">{t("page.proxyPools.desc")}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="secondary"
            icon="playlist_add"
            onClick={() => {
              // P2-27: never pre-fill importable text — the placeholder shows
              // the format, but a stray "Import" click must not save a fake proxy.
              openCreate();
              setBatchText("");
            }}
          >
            Batch Import
          </Button>
          <Button icon="add" onClick={openCreate}>Add Proxy Pool</Button>
        </div>
      </div>

      {/* Extra room below the action row: the Deploy Relay menu is a floating
          layer anchored under its trigger, and it is taller than the page gap,
          so reserve its height while open (all widths) to keep the Proxy Relay
          card title/subtitle and URL input visible instead of covered. */}
      <Card title="Default Relay" subtitle="Used by pools that do not set their own relay URL" icon="hub">
        <div className="flex flex-col md:flex-row gap-3 md:items-end">
          <Input
            className="flex-1 w-full"
            label="Default relay URL"
            placeholder="https://relay.example.com/?url={url}"
            value={relayDraft}
            onChange={(event: InputChangeEvent) => setRelayDraft(eventValue(event))}
          />
          <Button onClick={saveRelay} loading={savingRelay}>{t("common.save")}</Button>
          {relayUrl && <Badge variant="success" size="sm">{t("common.active")}</Badge>}
        </div>
        {/* Hint lives outside the input/button row: rendering it inside the
            Input made `items-end` align the button with the hint's last line. */}
        <p className="mt-2 text-xs text-text-muted">
          Deploy the Node/Docker relay for HTTP and SOCKS5. Include ?token=... in the relay URL if RELAY_TOKEN is enabled.
        </p>
        <p className="mt-3 text-xs text-text-muted">No proxy pools are used by default. Providers remain on direct egress until a pool is assigned.</p>
      </Card>

      <div className="border-t border-border-subtle" />

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-base font-semibold text-text-main">Proxy Pools</h2>
          <Badge variant="default">Total: {pools.length} pools · {totalEntries} proxies</Badge>
          <Badge variant={activeCount ? "success" : "default"}>Active: {activeCount}</Badge>
        </div>
        <div className="flex gap-1 rounded-lg border border-border-subtle bg-surface p-1">
          {(["all", "active", "disabled"] as const).map((value) => (
            <button key={value} type="button" onClick={() => setFilter(value)} className={`px-3 py-1.5 rounded-md text-xs font-medium ${filter === value ? "bg-brand-500 text-white" : "text-text-muted hover:text-text-main"}`}>
              {value === "all" ? "All" : value === "active" ? "Active" : "Disabled"}
            </button>
          ))}
        </div>
      </div>

      {loading ? (
        <div className="py-16 text-center text-text-muted"><span className="material-symbols-outlined animate-spin text-3xl">progress_activity</span></div>
      ) : loadError ? (
        <Card padding="lg" className="text-center">
          <div className="mx-auto mb-4 flex size-14 items-center justify-center rounded-2xl bg-red-500/10 text-red-500"><span className="material-symbols-outlined text-3xl">error</span></div>
          <h2 className="text-lg font-semibold text-text-main">{t("proxyPools.loadFailedTitle")}</h2>
          <p className="mt-1 text-sm text-red-600 dark:text-red-400 break-words">{loadError}</p>
          <Button className="mt-4" icon="refresh" onClick={() => void load()}>{t("common.retry")}</Button>
        </Card>
      ) : filteredPools.length === 0 ? (
        <Card padding="lg" className="text-center">
          <div className="mx-auto mb-4 flex size-14 items-center justify-center rounded-2xl bg-brand-500/10 text-brand-500"><span className="material-symbols-outlined text-3xl">router</span></div>
          <h2 className="text-lg font-semibold text-text-main">{filter === "all" ? "No proxy pools yet" : `No ${filter} pools`}</h2>
          <p className="mt-1 text-sm text-text-muted">Create a pool to add residential HTTP or SOCKS5 proxies, then assign it to any provider or API key connection.</p>
          {filter === "all" && <Button className="mt-4" icon="add" onClick={openCreate}>Add Proxy Pool</Button>}
        </Card>
      ) : (
        <div className="grid gap-4 lg:grid-cols-2">
          {filteredPools.map((pool) => (
            <Card key={pool.id} title={pool.name} subtitle={`${pool.entries.length} proxy entr${pool.entries.length === 1 ? "y" : "ies"}`} icon="router"
              action={<Toggle checked={pool.enabled} onChange={() => void togglePool(pool)} size="sm" />}>
              <div className="space-y-2">
                {pool.entries.map((entry) => {
                  const probe = probeResults[`${pool.id}:${entry.id}`];
                  return (
                    <div key={entry.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-border-subtle bg-surface-2/60 p-3">
                      <span className="material-symbols-outlined text-text-muted">{entry.url.startsWith("socks") ? "vpn_lock" : "lan"}</span>
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium text-text-main truncate">{entry.label || maskProxyUrl(entry.url)}</p>
                        <p className="text-xs text-text-muted truncate">{maskProxyUrl(entry.url)} · {entry.url.split(":")[0]?.toUpperCase()}</p>
                      </div>
                      <Badge variant={entry.enabled ? "success" : "default"} size="sm">{entry.enabled ? t("common.enabled") : t("common.disabled")}</Badge>
                      {probe && <span className={`text-xs ${probe.okProbe ? "text-green-600" : "text-red-500"}`}>{probe.ip || probe.error || `${probe.latencyMs || 0} ms`}</span>}
                      <Button size="xs" variant="secondary" icon="bolt" loading={probing === `${pool.id}:${entry.id}`} onClick={() => void probePool(pool, entry)}>
  {t("common.test")}
  </Button>
                    </div>
                  );
                })}
                <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
                  <span className="text-xs text-text-muted">
                    {pool.enabled ? "Pool active" : "Pool disabled"} · proxies assigned per provider or connection · relay:{" "}
                    {pool.relayUrl
                      ? <span className="font-mono">{pool.relayUrl}</span>
                      : relayUrl
                        ? <>default: <span className="font-mono">{relayUrl}</span></>
                        : "not set"}
                  </span>
                  <div className="flex gap-2">
                    <Button size="sm" variant="secondary" icon="edit" onClick={() => openEdit(pool)}>{t("common.edit")}</Button>
                    <Button size="sm" variant="danger" icon="delete" onClick={() => setDeleteTarget(pool)}>{t("common.delete")}</Button>
                  </div>
                </div>
              </div>
            </Card>
          ))}
        </div>
      )}

      <Modal isOpen={modalOpen} onClose={() => setModalOpen(false)} title={draft.id ? "Edit Proxy Pool" : "Add Proxy Pool"} size="2xl">
        <div className="flex flex-col gap-4 max-h-[75vh] overflow-y-auto pr-1">
          <Input label="Pool name" placeholder="My pool" value={draft.name} onChange={(event: InputChangeEvent) => setDraft((current) => ({ ...current, name: eventValue(event) }))} />
          <Input
            label="Relay URL (this pool only)"
            placeholder="https://relay-syd.example.com/?url={url}"
            hint="Leave empty to use the default relay. A relay near this pool's region lowers latency."
            value={draft.relayUrl}
            onChange={(event: InputChangeEvent) => setDraft((current) => ({ ...current, relayUrl: eventValue(event) }))}
          />
          <Toggle checked={draft.enabled} onChange={(enabled) => setDraft((current) => ({ ...current, enabled }))} label="Pool enabled" description="Disable a pool temporarily without deleting its entries." />
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2"><h3 className="text-sm font-semibold text-text-main">Proxy entries</h3><Button size="sm" variant="secondary" icon="add" onClick={() => setDraft((current) => ({ ...current, entries: [...current.entries, newEntry()] }))}>Add proxy</Button></div>
            <p className="text-xs text-text-muted">Examples: http://user:password@host:8080 · socks5://user:password@host:1080 · socks5h://user:password@host:1080</p>
            {draft.entries.map((entry) => (
              <div key={entry.id} className="grid gap-2 rounded-xl border border-border-subtle bg-surface-2/40 p-3 md:grid-cols-[1fr_1fr_auto_auto] md:items-end">
                {entry.locked ? (
                  <div className="flex flex-col gap-1">
                    <span className="text-xs font-medium text-text-muted">Proxy URL</span>
                    <div className="flex items-center gap-2">
                      <code className="min-w-0 flex-1 truncate rounded-[10px] bg-surface-2 px-3 py-2.5 text-sm text-text-muted" data-proxy-url-locked>
                        {entry.url}
                      </code>
                      <Button
                        size="sm"
                        variant="secondary"
                        icon="edit"
                        onClick={() => updateEntry(entry.id, { locked: false, changeUrl: true, url: "" })}
                      >
                        Change
                      </Button>
                    </div>
                    <span className="text-xs text-text-muted">Credentials are stored — press Change to enter a new URL.</span>
                  </div>
                ) : (
                  <Input label="Proxy URL" placeholder="socks5h://user:password@host:1080" value={entry.url} onChange={(event: InputChangeEvent) => updateEntry(entry.id, { url: eventValue(event) })} />
                )}
                <Input label="Label (optional)" placeholder="Label" value={entry.label || ""} onChange={(event: InputChangeEvent) => updateEntry(entry.id, { label: eventValue(event) })} />
                <Toggle checked={entry.enabled} onChange={(enabled) => updateEntry(entry.id, { enabled })} label="Enabled" size="sm" />
                <Button size="sm" variant="ghost" icon="delete" onClick={() => removePoolEntry(entry.id)} aria-label="Remove proxy" />
              </div>
            ))}
          </div>
          <div className="rounded-xl border border-border-subtle p-3">
            <div className="flex items-center justify-between gap-2"><h3 className="text-sm font-semibold text-text-main">Batch import</h3><span className="text-xs text-text-muted">one URL per line; optional label after comma</span></div>
            <textarea className="mt-2 min-h-24 w-full rounded-lg border border-border-subtle bg-surface-2 p-3 text-sm text-text-main outline-none focus:border-brand-500/40" placeholder={'socks5h://user:password@host:1080, Proxy 1\nhttp://user:password@host:8080, Proxy 2'} value={batchText} onChange={(event: InputChangeEvent) => setBatchText(eventValue(event))} />
            <Button className="mt-2" size="sm" variant="secondary" icon="playlist_add" onClick={importBatch} disabled={!batchText.trim()}>Import entries</Button>
          </div>
          <div className="flex gap-2 pt-1">
            <Button onClick={() => void savePool()} loading={savingPool} disabled={!draft.name.trim() || !draft.entries.some((entry) => entry.url.trim())} fullWidth>{t("common.save")}</Button>
            <Button onClick={() => setModalOpen(false)} variant="ghost" fullWidth>{t("common.cancel")}</Button>
          </div>
        </div>
      </Modal>

      <ConfirmModal
        isOpen={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        onConfirm={deletePool}
        title={t("proxyPools.deleteTitle")}
        message={t("proxyPools.deleteMsg", { name: deleteTarget?.name || "" })}
        confirmText={t("common.delete")}
        cancelText={t("common.cancel")}
        loading={deleting}
      />
    </div>
  );
}
