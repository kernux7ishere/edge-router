#!/usr/bin/env node
/**
 * Self-contained smoke test for relay/server.mjs.
 *
 * Starts a local HTTP CONNECT proxy and a local SOCKS5 proxy (with
 * username/password auth), then checks that the relay forwards requests
 * through each of them (including HTTPS + chunked streaming).
 *
 *   node relay/test-server.mjs
 *
 * Requires outbound internet access (uses httpbin.org / api.ipify.org).
 */

import http from "node:http";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const b64 = (value) => Buffer.from(value).toString("base64url");
const log = (message) => console.log(message);

let failures = 0;
const relayPort = 18787;
let relay;

// Never leave the relay behind (e.g. when a check hangs).
const cleanup = () => {
  relay?.kill();
  connectProxy.close();
  socksServer.close();
};
process.on("exit", cleanup);
process.on("SIGINT", () => process.exit(130));
process.on("SIGTERM", () => process.exit(143));
function check(name, condition, detail = "") {
  if (condition) log(`  ✓ ${name}`);
  else {
    failures += 1;
    log(`  ✗ ${name} ${detail}`);
  }
}

// --- HTTP CONNECT proxy (no auth) ---
const connectProxy = http.createServer((req, res) => {
  res.writeHead(405);
  res.end();
});
connectProxy.on("connect", (req, client, head) => {
  const [host, port] = req.url.split(":");
  const upstream = net.connect(Number(port), host, () => {
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head && head.length) upstream.write(head);
    upstream.pipe(client);
    client.pipe(upstream);
  });
  upstream.on("error", () => client.destroy());
});
await new Promise((resolve) => connectProxy.listen(0, "127.0.0.1", resolve));
const connectPort = connectProxy.address().port;

// --- SOCKS5 proxy (username/password) ---
const socksServer = net.createServer((socket) => {
  let state = "hello";
  let buffer = Buffer.alloc(0);
  const take = (n) => {
    const out = buffer.subarray(0, n);
    buffer = buffer.subarray(n);
    return out;
  };
  socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (state === "hello") {
        if (buffer.length < 2) return;
        const count = buffer[1];
        if (buffer.length < 2 + count) return;
        const methods = [...take(2 + count).subarray(2)];
        socket.write(Buffer.from([5, methods.includes(2) ? 2 : 0]));
        state = methods.includes(2) ? "auth" : "request";
      } else if (state === "auth") {
        if (buffer.length < 3) return;
        const userLen = buffer[1];
        if (buffer.length < 3 + userLen) return;
        const passLen = buffer[2 + userLen];
        if (buffer.length < 3 + userLen + passLen) return;
        const packet = take(3 + userLen + passLen);
        const user = packet.subarray(2, 2 + userLen).toString();
        const pass = packet.subarray(3 + userLen).toString();
        if (user === "user" && pass === "p@ss") {
          socket.write(Buffer.from([1, 0]));
          state = "request";
        } else {
          socket.write(Buffer.from([1, 1]));
          socket.destroy();
          return;
        }
      } else if (state === "request") {
        if (buffer.length < 5) return;
        const atyp = buffer[3];
        let addrLen;
        if (atyp === 1) addrLen = 4;
        else if (atyp === 3) addrLen = 1 + buffer[4];
        else {
          socket.destroy();
          return;
        }
        if (buffer.length < 4 + addrLen + 2) return;
        const packet = take(4 + addrLen + 2);
        const host = atyp === 1 ? [...packet.subarray(4, 8)].join(".") : packet.subarray(5, 5 + packet[4]).toString();
        const port = packet.readUInt16BE(4 + addrLen);
        state = "tunnel";
        const upstream = net.connect(port, host, () => {
          socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
          if (buffer.length) upstream.write(buffer);
          buffer = Buffer.alloc(0);
          upstream.pipe(socket);
          socket.pipe(upstream);
        });
        upstream.on("error", () => socket.destroy());
        return;
      } else {
        return;
      }
    }
  });
});
await new Promise((resolve) => socksServer.listen(0, "127.0.0.1", resolve));
const socksPort = socksServer.address().port;

// --- Relay ---
relay = spawn(process.execPath, [path.join(here, "server.mjs")], {
  env: { ...process.env, PORT: String(relayPort), RELAY_TOKEN: "test-token", ALLOWED_HOSTS: "httpbin.org,api.ipify.org" },
  stdio: ["ignore", "ignore", "inherit"],
});
await new Promise((resolve) => setTimeout(resolve, 700));

const relayUrl = (target) => `http://127.0.0.1:${relayPort}/?token=test-token&url=${encodeURIComponent(target)}`;

async function getJson(target, proxy) {
  const headers = { "x-forwarded-for": "1.2.3.4", "cf-ipcountry": "HK" };
  if (proxy) headers["x-relay-proxy"] = b64(proxy);
  const res = await fetch(relayUrl(target), { headers, signal: AbortSignal.timeout(30000) });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = { raw: text };
  }
  return { status: res.status, body };
}

async function postJson(target, proxy) {
  const headers = { "content-type": "application/json" };
  if (proxy) headers["x-relay-proxy"] = b64(proxy);
  const res = await fetch(relayUrl(target), {
    method: "POST",
    headers,
    body: JSON.stringify({ contents: [{ parts: [{ text: "hello" }] }] }),
    signal: AbortSignal.timeout(30000),
  });
  return { status: res.status, body: JSON.parse(await res.text()) };
}

try {
  log("relay smoke test");

  const direct = await getJson("https://httpbin.org/get?probe=1", null);
  check("direct request succeeds", direct.status === 200 && direct.body.args?.probe === "1");
  check("client IP headers are stripped", direct.body.headers?.["X-Forwarded-For"] === undefined);

  const viaHttp = await getJson("https://httpbin.org/get?probe=1", `http://127.0.0.1:${connectPort}`);
  check("HTTP CONNECT proxy is used", viaHttp.status === 200 && viaHttp.body.args?.probe === "1", `status=${viaHttp.status}`);

  const socksUrl = `socks5h://user:p%40ss@127.0.0.1:${socksPort}`;
  const viaSocks = await getJson("https://httpbin.org/get?probe=1", socksUrl);
  check("SOCKS5 (authenticated) proxy is used", viaSocks.status === 200 && viaSocks.body.args?.probe === "1", `status=${viaSocks.status}`);

  const badAuth = await getJson("https://httpbin.org/get", `socks5h://user:wrong@127.0.0.1:${socksPort}`);
  check("SOCKS5 rejects bad credentials", badAuth.status === 502 && /authentication/i.test(badAuth.body.error?.message || ""), JSON.stringify(badAuth.body));

  const postedDirect = await postJson("https://httpbin.org/post?x=1", null);
  check("POST bodies pass through directly", postedDirect.status === 200 && postedDirect.body.json?.contents?.[0]?.parts?.[0]?.text === "hello", JSON.stringify(postedDirect.body).slice(0, 200));
  const posted = await postJson("https://httpbin.org/post?x=1", socksUrl);
  check("POST bodies pass through SOCKS5", posted.status === 200 && posted.body.json?.contents?.[0]?.parts?.[0]?.text === "hello", JSON.stringify(posted.body).slice(0, 200));

  const stream = await fetch(relayUrl("https://httpbin.org/stream/3"), {
    headers: { "x-relay-proxy": b64(socksUrl) },
    signal: AbortSignal.timeout(30000),
  });
  const streamText = await stream.text();
  check("chunked streaming passes through SOCKS5", stream.status === 200 && streamText.trim().split("\n").length === 3);

  const probe = await fetch(`http://127.0.0.1:${relayPort}/probe?token=test-token`, {
    method: "POST",
    headers: { "x-relay-proxy": b64(socksUrl) },
    signal: AbortSignal.timeout(30000),
  });
  const probeBody = await probe.json();
  check("probe returns an egress IP", probeBody.ok === true && Boolean(probeBody.ip), JSON.stringify(probeBody));

  const blocked = await getJson("https://example.com/", null);
  check("host allowlist blocks unknown hosts", blocked.status === 403);

  const noToken = await fetch(`http://127.0.0.1:${relayPort}/?url=${encodeURIComponent("https://httpbin.org/get")}`, {
    signal: AbortSignal.timeout(30000),
  });
  check("missing relay token is rejected", noToken.status === 401);
} catch (err) {
  failures += 1;
  console.error("smoke test crashed:", err);
} finally {
  cleanup();
}

log(failures === 0 ? "\nall relay checks passed" : `\n${failures} relay check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
