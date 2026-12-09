#!/usr/bin/env node
/**
 * Diagnoses the live /v1/models answer: which branch answered, how many
 * models of each kind, and whether multi-kind data is present.
 *
 *   node scripts/diagnose-models.mjs [baseUrl] [token]
 *
 * The token is read from the first argument, the environment (EDGEROUTER_TOKEN)
 * or an interactive prompt — never from this file. Prints only aggregate
 * numbers and a few model ids, never the token or any key.
 */
import { createInterface } from "node:readline/promises";

const base = (process.argv[2] || "https://api.caelestia.ccwu.cc").replace(/\/+$/, "");
let token = process.argv[3] || process.env.EDGEROUTER_TOKEN || "";
if (!token && process.stdin.isTTY) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  token = (await rl.question("Master token (input hidden? no — use EDGEROUTER_TOKEN to avoid shell history): ")).trim();
  rl.close();
}
if (!token) {
  console.error("Missing token: pass it as the second argument or set EDGEROUTER_TOKEN.");
  process.exit(2);
}

const auth = { Authorization: `Bearer ${token}` };
async function get(path) {
  const res = await fetch(`${base}${path}`, { headers: auth });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body, headers: res.headers };
}

const models = await get("/v1/models");
console.log(`GET /v1/models            ${models.status}`);
console.log(`  X-EdgeRouter-Models         ${models.headers.get("x-edgerouter-models") ?? "(none)"}`);
console.log(`  X-EdgeRouter-Models-Fallback ${models.headers.get("x-edgerouter-models-fallback") ?? "(none)"}`);
if (Array.isArray(models.body?.data)) {
  const data = models.body.data;
  const shapes = new Set(data.map((e) => (typeof e === "string" ? "string" : "object")));
  const entries = data.map((e) => (typeof e === "string" ? JSON.parse(e) : e));
  const multi = entries.filter((e) => Array.isArray(e.kinds) && e.kinds.length > 1);
  console.log(`  total ${data.length}, entry shapes: ${[...shapes].join(", ")}`);
  console.log(`  with kinds: ${entries.filter((e) => Array.isArray(e.kinds)).length}, multi-kind: ${multi.length}`);
  const gem = entries.filter((e) => String(e.id).startsWith("gemini/")).length;
  console.log(`  gemini/*: ${gem}`);
} else {
  console.log("  body:", String(models.body).slice(0, 200));
}

for (const kind of ["chat", "embeddings", "images", "transcriptions"]) {
  const r = await get(`/v1/models?kind=${kind}`);
  const entries = Array.isArray(r.body?.data) ? r.body.data.map((e) => (typeof e === "string" ? JSON.parse(e) : e)) : [];
  const multi = entries.filter((e) => Array.isArray(e.kinds) && e.kinds.length > 1).length;
  console.log(`kind=${kind.padEnd(15)} ${r.status} total=${String(entries.length).padEnd(4)} multi=${multi} mode=${r.headers.get("x-edgerouter-models") ?? "-"}`);
}

const status = await get("/api/admin/models/sync/status");
console.log(`\nGET sync/status          ${status.status}`);
if (status.body && typeof status.body === "object") {
  const b = status.body;
  console.log(`  synced: ${b.synced}, lists: ${JSON.stringify(b.lists)}`);
  console.log(`  compiled providers: ${b.providerCount}, lastError: ${b.lastError ?? "none"}`);
  console.log(`  gemini compiled: ${Array.isArray(b.providers) && b.providers.includes("gemini")}`);
}
