#!/usr/bin/env node
/**
 * EdgeRouter egress relay
 * -----------------------
 * A tiny zero-dependency forward relay for Cloudflare Workers.
 *
 * Two jobs:
 *   1. Forward a request from the relay's egress IP (geo-blocked providers).
 *   2. Dial an HTTP / HTTPS / SOCKS5 upstream proxy for a request when the
 *      worker sends the `x-relay-proxy` header (base64url-encoded proxy URL).
 *      This is how a residential/VPS proxy is used from Cloudflare.
 *
 * Run it on any host (VPS, Fly.io, Railway, Render, ...):
 *
 *   RELAY_TOKEN=change-me node server.mjs
 *
 * Then set:
 *   - Providers → Proxy Pools → Deploy Relay → Node/Docker URL
 *       https://relay.example.com/?url={url}
 *   - A pool entry, e.g.
 *       http://user:pass@203.0.113.10:8080
 *       socks5h://user:pass@203.0.113.10:1080
 *
 * Supported request shapes:
 *   GET|POST /?url=<url-encoded target>     (template relay, recommended)
 *   GET|POST /https://host/path?query       (prefix relay)
 *   POST /probe                             (egress IP probe)
 *
 * Configuration (environment variables):
 *   PORT            listen port (default 8787)
 *   RELAY_TOKEN     shared secret; when set, requests must send
 *                   `x-relay-token: <token>` (or `?token=<token>`)
 *   ALLOWED_HOSTS   comma-separated host allowlist. Supports wildcards:
 *                   `generativelanguage.googleapis.com,*.googleapis.com`
 *   MAX_BODY_BYTES  reject request bodies larger than this (default 32 MiB)
 *   RELAY_TIMEOUT_MS upstream request timeout (default 600000 = 10 min)
 *   PROBE_URL       target used by POST /probe (default https://api.ipify.org)
 *
 * No npm dependencies. Requires Node.js 18+.
 */

import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import dns from "node:dns/promises";
import { Readable } from "node:stream";

const PORT = Number(process.env.PORT || 8787);
const RELAY_TOKEN = (process.env.RELAY_TOKEN || "").trim();
const MAX_BODY_BYTES = Number(process.env.MAX_BODY_BYTES || 32 * 1024 * 1024);
const RELAY_TIMEOUT_MS = Number(process.env.RELAY_TIMEOUT_MS || 10 * 60 * 1000);
const PROBE_URL = process.env.PROBE_URL || "https://api.ipify.org?format=json";
const HANDSHAKE_TIMEOUT_MS = 15000;

const DEFAULT_ALLOWED_HOSTS = ["generativelanguage.googleapis.com"];
const ALLOWED_HOSTS = (process.env.ALLOWED_HOSTS || "")
  .split(",")
  .map((h) => h.trim().toLowerCase())
  .filter(Boolean);
const allowedHosts = ALLOWED_HOSTS.length > 0 ? ALLOWED_HOSTS : DEFAULT_ALLOWED_HOSTS;

/** Headers that must never be forwarded to the upstream. */
const REQUEST_HEADER_BLOCKLIST = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
  "accept-encoding",
  "x-relay-token",
  "x-relay-proxy",
  "cookie",
  // Client IP / geo hints must not follow the request: the whole point is that
  // the upstream sees the relay/proxy region, not the caller's.
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
  "cf-connecting-ip",
  "cf-ipcountry",
  "cf-ray",
  "cf-visitor",
  "true-client-ip",
  "cdn-loop",
]);

/** Headers that must not be relayed back to the caller. */
const RESPONSE_HEADER_BLOCKLIST = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-encoding",
  "content-length",
  "set-cookie",
]);

const PROXY_SCHEMES = new Set(["http:", "https:", "socks5:", "socks5h:"]);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function hostMatches(host, pattern) {
  if (pattern.startsWith("*.")) {
    const suffix = pattern.slice(1); // ".googleapis.com"
    return host.endsWith(suffix) && host.length > suffix.length;
  }
  return host === pattern;
}

function hostAllowed(host) {
  return allowedHosts.some((pattern) => hostMatches(host, pattern));
}

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "*",
    "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
  });
  res.end(body);
}

/**
 * Extracts the upstream target from the request URL. Supports both
 * `/?url=<encoded>` and `/https://host/path?query` shapes.
 */
function resolveTargetUrl(reqUrl) {
  const parsed = new URL(reqUrl, "http://relay.invalid");
  const queryTarget = parsed.searchParams.get("url");
  if (queryTarget) return queryTarget;

  const raw = reqUrl.startsWith("/") ? reqUrl.slice(1) : reqUrl;
  if (/^https?:\/\//i.test(raw)) return raw;
  return "";
}

function checkToken(req, parsed) {
  if (!RELAY_TOKEN) return true;
  const header = req.headers["x-relay-token"];
  const provided = Array.isArray(header) ? header[0] : header;
  if (provided && provided === RELAY_TOKEN) return true;
  return parsed.searchParams.get("token") === RELAY_TOKEN;
}

/** Decodes the `x-relay-proxy` header into a dialable proxy descriptor. */
function parseRelayProxy(req) {
  const raw = req.headers["x-relay-proxy"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value) return null;

  let decoded;
  try {
    decoded = Buffer.from(value, "base64url").toString("utf8").trim();
  } catch {
    throw new Error("Invalid x-relay-proxy encoding");
  }

  const url = new URL(decoded);
  if (!PROXY_SCHEMES.has(url.protocol)) {
    throw new Error(`Unsupported proxy scheme ${url.protocol}`);
  }
  const defaultPort = url.protocol.startsWith("socks") ? 1080 : url.protocol === "https:" ? 443 : 80;
  return {
    protocol: url.protocol,
    hostname: url.hostname,
    port: Number(url.port || defaultPort),
    username: url.username ? decodeURIComponent(url.username) : "",
    password: url.password ? decodeURIComponent(url.password) : "",
  };
}

function proxyAuthHeader(proxy) {
  if (!proxy.username) return null;
  const token = Buffer.from(`${proxy.username}:${proxy.password}`).toString("base64");
  return `Basic ${token}`;
}

/**
 * DNS lookup used for direct requests. `autoSelectFamily` makes Node try both
 * families, so IPv6-only hosts keep working while IPv4-first hosts are not
 * starved (Node truncates the address list to 4 entries).
 */
function resolveAddress(hostname, options, callback) {
  const lookupOptions = { ...(options || {}), all: true, autoSelectFamily: true, verbatim: false };
  dns
    .lookup(hostname, lookupOptions)
    .then((addresses) => {
      const list = Array.isArray(addresses) ? addresses : [{ address: addresses, family: 4 }];
      if (options?.all || options?.autoSelectFamily) {
        if (list.length === 0) {
          callback(Object.assign(new Error(`No address for ${hostname}`), { code: "ENOTFOUND" }));
          return;
        }
        callback(null, list);
        return;
      }
      const chosen = list.find((item) => item.family === 4) || list[0];
      if (!chosen) {
        callback(Object.assign(new Error(`No address for ${hostname}`), { code: "ENOTFOUND" }));
        return;
      }
      callback(null, chosen.address, chosen.family);
    })
    .catch(callback);
}

// ---------------------------------------------------------------------------
// Proxy handshakes
// ---------------------------------------------------------------------------

function connectSocket(host, port, timeoutMs = HANDSHAKE_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const onError = (err) => {
      socket.destroy();
      reject(err);
    };
    socket.once("error", onError);
    socket.setTimeout(timeoutMs, () => {
      onError(new Error(`Connection to ${host}:${port} timed out`));
    });
    socket.once("connect", () => {
      socket.setTimeout(0);
      socket.removeListener("error", onError);
      resolve(socket);
    });
  });
}

function wrapTls(socket, servername, timeoutMs = HANDSHAKE_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const tlsSocket = tls.connect(
      { socket, host: socket.remoteAddress, servername, ALPNProtocols: ["http/1.1"] },
      () => {
        tlsSocket.setTimeout(0);
        resolve(tlsSocket);
      },
    );
    tlsSocket.setTimeout(timeoutMs, () => {
      tlsSocket.destroy(new Error(`TLS handshake with ${servername} timed out`));
    });
    tlsSocket.once("error", reject);
  });
}

/**
 * Reads a response head (CRLFCRLF) from a raw socket. Any bytes that follow the
 * head are returned so they can be re-injected (e.g. a ServerHello that arrived
 * in the same TCP segment as the CONNECT reply).
 */
function readHttpHead(socket, timeoutMs = HANDSHAKE_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const cleanup = () => {
      socket.removeListener("data", onData);
      socket.removeListener("error", onError);
      socket.setTimeout(0);
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf("\r\n\r\n");
      if (end === -1) {
        if (buffer.length > 64 * 1024) {
          cleanup();
          reject(new Error("Proxy response head too large"));
        }
        return;
      }
      const head = buffer.subarray(0, end).toString("utf8");
      const rest = buffer.subarray(end + 4);
      cleanup();
      resolve({ head, rest });
    };
    socket.on("data", onData);
    socket.once("error", onError);
    socket.setTimeout(timeoutMs, () => {
      cleanup();
      reject(new Error("Proxy handshake timed out"));
    });
  });
}

// Bytes that arrived with a proxy reply, consumed once by the tunnel setup.
const prebuffered = new WeakMap();
// Read buffer for SOCKS negotiation.
const byteQueue = new WeakMap();

function applyPrebuffered(socket, buffer) {
  prebuffered.set(socket, Buffer.from(buffer));
}

function takePrebuffered(socket) {
  const pre = prebuffered.get(socket);
  prebuffered.delete(socket);
  return pre;
}

/**
 * Forwards an incoming request body into the tunnel and waits for it to finish,
 * so no response bytes can arrive while the upload is still in flight.
 */
function pipeRequestBody(body, socket) {
  return new Promise((resolve, reject) => {
    const fail = (err) => reject(err);
    body.once("error", fail);
    socket.once("error", fail);
    socket.once("close", () => resolve());
    body.pipe(socket, { end: false });
    body.once("end", () => resolve());
  });
}

function flushPending(socket, chunks) {
  if (socket.readableFlowing === null || socket.readableFlowing === false) {
    for (const chunk of chunks) socket.push(chunk);
  } else {
    for (const chunk of chunks) {
      for (const listener of socket.listeners("data")) listener(chunk);
    }
  }
}

/** HTTP CONNECT tunnel through an HTTP(S) proxy. */
async function httpConnectTunnel(proxy, targetHost, targetPort) {
  let socket = await connectSocket(proxy.hostname, proxy.port);
  if (proxy.protocol === "https:") {
    socket = await wrapTls(socket, proxy.hostname);
  }
  const auth = proxyAuthHeader(proxy);
  const lines = [
    `CONNECT ${targetHost}:${targetPort} HTTP/1.1`,
    `Host: ${targetHost}:${targetPort}`,
    "Proxy-Connection: Keep-Alive",
  ];
  if (auth) lines.push(`Proxy-Authorization: ${auth}`);
  socket.write(lines.join("\r\n") + "\r\n\r\n");

  const { head, rest } = await readHttpHead(socket);
  const statusLine = head.split("\r\n")[0] || "";
  const status = Number(statusLine.split(" ")[1] || 0);
  if (status !== 200) {
    socket.destroy();
    throw new Error(`HTTP proxy CONNECT failed: ${statusLine || "no response"}`);
  }
  if (rest.length > 0) applyPrebuffered(socket, rest);
  return socket;
}

/** SOCKS5 / SOCKS5H connect. `socks5h` resolves DNS remotely. */
async function socks5Connect(proxy, targetHost, targetPort) {
  const socket = await connectSocket(proxy.hostname, proxy.port);
  const remoteDns = proxy.protocol === "socks5h:";

  const send = (buf) => socket.write(buf);
  const readBytes = (n) => readExact(socket, n);

  try {
    const methods = proxy.username ? [0x00, 0x02] : [0x00];
    send(Buffer.from([0x05, methods.length, ...methods]));

    const [version, method] = await readBytes(2);
    if (version !== 0x05) throw new Error("Invalid SOCKS5 version");
    if (method === 0xff) throw new Error("SOCKS5: no acceptable authentication method");

    if (method === 0x02) {
      if (!proxy.username) throw new Error("SOCKS5: proxy requires authentication");
      const user = Buffer.from(proxy.username);
      const pass = Buffer.from(proxy.password);
      if (user.length > 255 || pass.length > 255) throw new Error("SOCKS5: credentials too long");
      send(Buffer.from([0x01, user.length, ...user, pass.length, ...pass]));
      const [, authStatus] = await readBytes(2);
      if (authStatus !== 0x00) throw new Error("SOCKS5: authentication failed");
    }

    let address;
    if (remoteDns) {
      const host = Buffer.from(targetHost);
      if (host.length > 255) throw new Error("SOCKS5: hostname too long");
      address = Buffer.from([0x03, host.length, ...host]);
    } else {
      const resolved = net.isIP(targetHost)
        ? { address: targetHost, family: net.isIP(targetHost) }
        : await dns.lookup(targetHost, { family: 4 });
      if (resolved.family === 6) {
        address = Buffer.from([0x04, ...expandIpv6(resolved.address)]);
      } else {
        address = Buffer.from([0x01, ...resolved.address.split(".").map(Number)]);
      }
    }

    const port = Buffer.from([(targetPort >> 8) & 0xff, targetPort & 0xff]);
    send(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), address, port]));

    const head = await readBytes(4);
    if (head[0] !== 0x05) throw new Error("Invalid SOCKS5 reply");
    if (head[1] !== 0x00) throw new Error(`SOCKS5 connect failed (code ${head[1]})`);

    let addrLen = 0;
    if (head[3] === 0x01) addrLen = 4;
    else if (head[3] === 0x04) addrLen = 16;
    else if (head[3] === 0x03) {
      const [len] = await readBytes(1);
      addrLen = len;
    } else {
      throw new Error("Invalid SOCKS5 address type");
    }
    // Consume the bound address + port.
    await readBytes(addrLen + 2);

    const leftover = byteQueue.get(socket);
    byteQueue.delete(socket);
    if (leftover && leftover.length > 0) applyPrebuffered(socket, leftover);
    return socket;
  } catch (err) {
    socket.destroy();
    throw err;
  }
}

function expandIpv6(address) {
  const [head, tail] = address.split("::");
  const headParts = head ? head.split(":") : [];
  const tailParts = tail ? tail.split(":") : [];
  const missing = 8 - headParts.length - tailParts.length;
  const groups = [...headParts, ...Array(Math.max(0, missing)).fill("0"), ...tailParts];
  const bytes = [];
  for (const group of groups) {
    const value = parseInt(group || "0", 16);
    bytes.push((value >> 8) & 0xff, value & 0xff);
  }
  return bytes;
}

/** Reads exactly N bytes from a raw socket, buffering any extra. */
function readExact(socket, length, timeoutMs = HANDSHAKE_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let buffered = byteQueue.get(socket) || Buffer.alloc(0);
    if (buffered.length >= length) {
      const out = buffered.subarray(0, length);
      byteQueue.set(socket, buffered.subarray(length));
      resolve([...out]);
      return;
    }

    const cleanup = () => {
      socket.removeListener("data", onData);
      socket.removeListener("error", onError);
      socket.setTimeout(0);
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    const onData = (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      if (buffered.length < length) {
        byteQueue.set(socket, buffered);
        return;
      }
      const out = buffered.subarray(0, length);
      byteQueue.set(socket, buffered.subarray(length));
      cleanup();
      resolve([...out]);
    };
    socket.on("data", onData);
    socket.once("error", onError);
    socket.setTimeout(timeoutMs, () => {
      cleanup();
      reject(new Error("Proxy handshake timed out"));
    });
  });
}

function openTunnel(proxy, targetHost, targetPort) {
  if (proxy.protocol === "socks5:" || proxy.protocol === "socks5h:") {
    return socks5Connect(proxy, targetHost, targetPort);
  }
  return httpConnectTunnel(proxy, targetHost, targetPort);
}

// ---------------------------------------------------------------------------
// Minimal HTTP/1.1 response parser for tunnelled requests
// ---------------------------------------------------------------------------

function findHeaderEnd(buffer) {
  const lf = buffer.indexOf("\n\n");
  const crlf = buffer.indexOf("\r\n\r\n");
  if (crlf !== -1 && (lf === -1 || crlf <= lf)) return { end: crlf, skip: 4 };
  if (lf !== -1) return { end: lf, skip: 2 };
  return null;
}

function parseStatusAndHeaders(head) {
  const lines = head.split(/\r?\n/);
  const statusCode = Number(lines[0]?.split(" ")[1] || 0);
  const headers = {};
  const raw = {};
  for (const line of lines.slice(1)) {
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    const name = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    raw[name] = raw[name] ? `${raw[name]}, ${value}` : value;
  }
  for (const [name, value] of Object.entries(raw)) {
    if (RESPONSE_HEADER_BLOCKLIST.has(name)) continue;
    headers[name] = value;
  }
  headers["access-control-allow-origin"] = "*";
  headers["access-control-expose-headers"] = "*";
  return { statusCode, headers, raw };
}

function decodeChunked(chunks, flush) {
  let buffer = Buffer.concat(chunks);
  const out = [];
  for (;;) {
    const lineEnd = buffer.indexOf("\r\n");
    if (lineEnd === -1) break;
    const size = parseInt(buffer.subarray(0, lineEnd).toString("utf8").split(";")[0], 16);
    if (Number.isNaN(size)) throw new Error("Invalid chunked encoding");
    if (size === 0) {
      if (flush) return { done: true, data: Buffer.concat(out), rest: buffer };
      // Trailers may not have arrived yet.
      if (buffer.indexOf("\r\n", lineEnd + 2) !== -1) return { done: true, data: Buffer.concat(out), rest: buffer };
      break;
    }
    if (buffer.length < lineEnd + 2 + size + 2) break;
    out.push(buffer.subarray(lineEnd + 2, lineEnd + 2 + size));
    buffer = buffer.subarray(lineEnd + 2 + size + 2);
  }
  return { done: false, data: Buffer.concat(out), rest: buffer };
}

/**
 * Parses the start of a tunneled HTTP response and returns a Readable stream of
 * the decoded body.
 */
function createResponseParser() {
  let buffer = Buffer.alloc(0);
  let settled = false;
  let statusCode = 0;
  let headers = {};
  let mode = "length";
  let expectedLength = null;
  let bodyQueue = [];
  let ended = false;
  let onReady = null;
  let onBody = null;
  let onEnd = null;

  const deliverReady = () => {
    if (!onReady) return;
    onReady({ statusCode, headers });
    onReady = null;
  };
  const deliverBody = (data) => {
    if (!data || data.length === 0) return;
    if (onBody) onBody(data);
    else bodyQueue.push(data);
  };
  const deliverEnd = () => {
    ended = true;
    if (onEnd) onEnd();
  };

  const push = (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    if (!settled) {
      const found = findHeaderEnd(buffer);
      if (!found) {
        if (buffer.length > 64 * 1024) throw new Error("Upstream response head too large");
        return;
      }
      settled = true;
      const parsed = parseStatusAndHeaders(buffer.subarray(0, found.end).toString("utf8"));
      statusCode = parsed.statusCode;
      headers = parsed.headers;
      const te = (parsed.raw["transfer-encoding"] || "").toLowerCase();
      if (parsed.raw["content-encoding"]) headers["content-encoding"] = parsed.raw["content-encoding"];
      if (te.includes("chunked")) {
        mode = "chunked";
      } else if (parsed.raw["content-length"] !== undefined) {
        headers["content-length"] = parsed.raw["content-length"];
        expectedLength = Number(parsed.raw["content-length"]);
        mode = "length";
      } else if (statusCode === 204 || statusCode === 304 || statusCode === 101) {
        mode = "none";
      } else {
        mode = "close";
      }
      buffer = buffer.subarray(found.end + found.skip);
      deliverReady();
    }

    if (ended) return;

    if (mode === "chunked") {
      try {
        const { done, data } = decodeChunked([buffer], false);
        buffer = Buffer.alloc(0);
        deliverBody(data);
        if (done) deliverEnd();
      } catch {
        deliverEnd();
      }
    } else if (mode === "length") {
      const take = buffer.subarray(0, expectedLength);
      buffer = buffer.subarray(take.length);
      deliverBody(take);
      if (buffer.length === 0 && take.length === expectedLength) deliverEnd();
      if ((expectedLength ?? 0) <= 0) deliverEnd();
    } else if (mode === "none") {
      deliverEnd();
    } else {
      deliverBody(buffer);
      buffer = Buffer.alloc(0);
    }
  };

  const end = () => {
    if (ended) return;
    if (!settled) {
      buffer = Buffer.alloc(0);
      return;
    }
    if (mode === "chunked") {
      try {
        const { done, data } = decodeChunked([buffer], true);
        deliverBody(data);
        if (!done) deliverEnd();
      } catch {
        deliverEnd();
      }
    } else if (mode === "length") {
      deliverBody(buffer);
    } else if (mode === "close") {
      deliverBody(buffer);
    }
    buffer = Buffer.alloc(0);
    deliverEnd();
  };

  return {
    push,
    end,
    isSettled: () => settled,
    ready: (handler) => {
      onReady = handler;
      if (settled) deliverReady();
    },
    body: (handler) => {
      onBody = handler;
      for (const data of bodyQueue) handler(data);
      bodyQueue = [];
      if (ended) deliverEnd();
    },
    done: (handler) => {
      onEnd = handler;
      if (ended) handler();
    },
  };
}

// ---------------------------------------------------------------------------
// Request execution
// ---------------------------------------------------------------------------

const AGENT = new http.Agent({ keepAlive: false });
const TLS_AGENT = new https.Agent({ keepAlive: false });

/**
 * Performs an upstream request, optionally through a proxy. Resolves with the
 * upstream response (`Response`-compatible: status, headers, body stream), or
 * rejects with a dial/TLS error.
 */
function pairsToObject(rawHeaders) {
  const out = {};
  for (let idx = 0; idx < rawHeaders.length; idx += 2) {
    out[String(rawHeaders[idx]).toLowerCase()] = rawHeaders[idx + 1];
  }
  return out;
}

function performRequest({ targetUrl, proxy, headers, method, body, bodyLength }) {
  const isHttps = targetUrl.protocol === "https:";
  const targetPort = Number(targetUrl.port || (isHttps ? 443 : 80));
  const targetPath = targetUrl.pathname + targetUrl.search;
  const requestHeaders = { ...headers, host: targetUrl.host };

  if (!proxy) {
    return new Promise((resolve, reject) => {
      const transport = isHttps ? https : http;
      const req = transport.request(
        {
          protocol: targetUrl.protocol,
          hostname: targetUrl.hostname,
          port: targetPort,
          method,
          path: targetPath,
          headers: {
            ...requestHeaders,
            ...(bodyLength > 0 ? { "content-length": String(bodyLength) } : {}),
          },
          agent: isHttps ? TLS_AGENT : AGENT,
          lookup: resolveAddress,
          timeout: RELAY_TIMEOUT_MS,
        },
        (upstream) => {
          const responseHeaders = {
            "access-control-allow-origin": "*",
            "access-control-expose-headers": "*",
          };
          for (const [name, value] of Object.entries(pairsToObject(upstream.rawHeaders))) {
            if (RESPONSE_HEADER_BLOCKLIST.has(name)) continue;
            responseHeaders[name] = value;
          }
          resolve({ statusCode: upstream.statusCode || 502, headers: responseHeaders, stream: upstream });
        },
      );
      req.on("timeout", () => req.destroy(new Error("Relay upstream timeout")));
      req.once("error", reject);
      if (body) body.pipe(req);
      else req.end();
    });
  }

  const proxyIsHttp = proxy.protocol === "http:" || proxy.protocol === "https:";
  if (proxyIsHttp && !isHttps) {
    // Plain HTTP target: send absolute-form straight to the proxy.
    return new Promise((resolve, reject) => {
      const transport = proxy.protocol === "https:" ? https : http;
      const auth = proxyAuthHeader(proxy);
      const req = transport.request(
        {
          protocol: proxy.protocol,
          hostname: proxy.hostname,
          port: proxy.port,
          method,
          path: targetUrl.href,
          headers: {
            ...requestHeaders,
            ...(auth ? { "proxy-authorization": auth } : {}),
            ...(bodyLength > 0 ? { "content-length": String(bodyLength) } : {}),
          },
          agent: false,
          timeout: RELAY_TIMEOUT_MS,
        },
        (upstream) => {
          const responseHeaders = {
            "access-control-allow-origin": "*",
            "access-control-expose-headers": "*",
          };
          for (const [name, value] of Object.entries(pairsToObject(upstream.rawHeaders))) {
            if (RESPONSE_HEADER_BLOCKLIST.has(name)) continue;
            responseHeaders[name] = value;
          }
          resolve({ statusCode: upstream.statusCode || 502, headers: responseHeaders, stream: upstream });
        },
      );
      req.on("timeout", () => req.destroy(new Error("Relay upstream timeout")));
      req.once("error", reject);
      if (body) body.pipe(req);
      else req.end();
    });
  }

  // Tunnel to the target (CONNECT or SOCKS5), then speak HTTP inside it.
  return openTunnel(proxy, targetUrl.hostname, targetPort).then(async (tunnel) => {
    // Capture handshake leftovers: they can be the start of the TLS handshake.
    const pending = [];
    const pre = takePrebuffered(tunnel);
    if (pre && pre.length > 0) pending.push(pre);
    tunnel.on("data", (chunk) => pending.push(chunk));
    tunnel.resume();

    const socket = isHttps ? await wrapTls(tunnel, targetUrl.hostname) : tunnel;

    // Send the request head first. For proxied POSTs the caller is still
    // streaming the request body in, so we must not attach the response parser
    // until that body has been fully forwarded (HTTP/1.1 ordering).
    const head =
      `${method} ${targetPath} HTTP/1.1\r\n` +
      Object.entries({
        ...requestHeaders,
        ...(bodyLength > 0 ? { "content-length": String(bodyLength) } : {}),
      })
        .filter(([, value]) => value !== undefined && value !== null)
        .map(([name, value]) => `${name}: ${value}`)
        .join("\r\n") +
      "\r\n\r\n";
    socket.write(head);
    if (body) await pipeRequestBody(body, socket);

    const parser = createResponseParser();
    socket.on("data", (chunk) => parser.push(chunk));
    socket.on("end", () => parser.end());
    socket.on("error", () => parser.end());
    socket.on("close", () => parser.end());

    const responseReady = new Promise((resolve) => parser.ready(resolve));
    const bodyStream = new Readable({
      read() {},
    });
    parser.body((data) => bodyStream.push(data));
    parser.done(() => bodyStream.push(null));

    flushPending(socket, pending);
    socket.resume();

    const timer = setTimeout(() => {
      socket.destroy(new Error("Relay upstream timeout"));
      bodyStream.destroy(new Error("Relay upstream timeout"));
    }, RELAY_TIMEOUT_MS);
    if (typeof timer.unref === "function") timer.unref();
    bodyStream.on("close", () => clearTimeout(timer));

    const { statusCode, headers: responseHeaders } = await responseReady;
    return { statusCode, headers: responseHeaders, stream: bodyStream };
  });
}

// ---------------------------------------------------------------------------
// HTTP handlers
// ---------------------------------------------------------------------------

async function handleProbe(req, res, parsed) {
  if (!checkToken(req, parsed)) {
    json(res, 401, { error: { message: "Invalid or missing relay token", type: "relay_auth" } });
    return;
  }
  let proxy;
  try {
    proxy = parseRelayProxy(req);
  } catch (err) {
    json(res, 400, { error: { message: err.message, type: "relay_bad_proxy" } });
    return;
  }

  const started = Date.now();
  try {
    const targetUrl = new URL(PROBE_URL);
    const upstream = await performRequest({
      targetUrl,
      proxy,
      headers: { accept: "application/json", "user-agent": "edgerouter-relay-probe" },
      method: "GET",
      body: null,
      bodyLength: 0,
    });
    const chunks = [];
    let size = 0;
    for await (const chunk of upstream.stream) {
      chunks.push(chunk);
      size += chunk.length;
      if (size > 64 * 1024) break;
    }
    const text = Buffer.concat(chunks).toString("utf8");
    let ip;
    try {
      const data = JSON.parse(text);
      ip = typeof data.ip === "string" ? data.ip : undefined;
    } catch {}
    json(res, 200, {
      ok: true,
      status: upstream.statusCode,
      ip,
      latencyMs: Date.now() - started,
      proxy: proxy ? `${proxy.protocol}//${proxy.hostname}:${proxy.port}` : null,
    });
  } catch (err) {
    json(res, 200, {
      ok: false,
      latencyMs: Date.now() - started,
      error: { message: err instanceof Error ? err.message : String(err), type: "relay_probe_error" },
    });
  }
}

async function handle(req, res) {
  const parsed = new URL(req.url || "/", "http://relay.invalid");

  if (parsed.pathname === "/probe") {
    await handleProbe(req, res, parsed);
    return;
  }

  if (parsed.pathname === "/" && !parsed.searchParams.get("url") && !/^\/https?:\/\//i.test(req.url || "")) {
    json(res, 200, {
      ok: true,
      service: "edgerouter-egress-relay",
      allowedHosts,
      usage: "POST /?url=<encoded upstream url>",
      supports: ["http", "https", "socks5", "socks5h"],
    });
    return;
  }

  if (!checkToken(req, parsed)) {
    json(res, 401, { error: { message: "Invalid or missing relay token", type: "relay_auth" } });
    return;
  }

  const target = resolveTargetUrl(req.url || "");
  let targetUrl;
  try {
    targetUrl = new URL(target);
  } catch {
    json(res, 400, { error: { message: "Missing or invalid upstream url", type: "relay_bad_request" } });
    return;
  }

  if (targetUrl.protocol !== "https:" && targetUrl.protocol !== "http:") {
    json(res, 400, { error: { message: "Only http(s) upstreams are allowed", type: "relay_bad_request" } });
    return;
  }

  const host = targetUrl.hostname.toLowerCase();
  if (!hostAllowed(host)) {
    json(res, 403, {
      error: {
        message: `Host "${host}" is not in ALLOWED_HOSTS (${allowedHosts.join(", ")})`,
        type: "relay_host_blocked",
      },
    });
    return;
  }

  let proxy;
  try {
    proxy = parseRelayProxy(req);
  } catch (err) {
    json(res, 400, { error: { message: err.message, type: "relay_bad_proxy" } });
    return;
  }

  const headers = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (REQUEST_HEADER_BLOCKLIST.has(name.toLowerCase())) continue;
    headers[name] = Array.isArray(value) ? value.join(", ") : value;
  }

  const method = (req.method || "GET").toUpperCase();
  const hasBody = method !== "GET" && method !== "HEAD";
  const declaredLength = Number(req.headers["content-length"] || 0);
  if (declaredLength > MAX_BODY_BYTES) {
    json(res, 413, { error: { message: "Request body too large", type: "relay_body_too_large" } });
    return;
  }

  try {
    const upstream = await performRequest({
      targetUrl,
      proxy,
      headers,
      method,
      body: hasBody ? req : null,
      bodyLength: declaredLength,
    });
    res.writeHead(upstream.statusCode, upstream.headers);
    upstream.stream.on("error", () => res.destroy());
    req.on("aborted", () => upstream.stream.destroy());
    upstream.stream.pipe(res);
  } catch (err) {
    if (!res.headersSent) {
      json(res, 502, {
        error: {
          message: `Relay upstream error: ${err instanceof Error ? err.message : String(err)}`,
          type: "relay_upstream_error",
        },
      });
    } else {
      res.destroy();
    }
  }
}

const server = http.createServer((req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "*",
      "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
      "access-control-max-age": "86400",
    });
    res.end();
    return;
  }

  if ((req.url || "").split("?")[0] === "/healthz") {
    json(res, 200, { ok: true, allowedHosts, auth: Boolean(RELAY_TOKEN) });
    return;
  }

  handle(req, res).catch((err) => {
    if (!res.headersSent) {
      json(res, 500, {
        error: { message: err instanceof Error ? err.message : String(err), type: "relay_internal" },
      });
    } else {
      res.destroy();
    }
  });
});

server.listen(PORT, () => {
  console.log(`[edge-router-relay] listening on :${PORT}`);
  console.log(`[edge-router-relay] allowed hosts: ${allowedHosts.join(", ")}`);
  console.log("[edge-router-relay] upstream proxies: http, https, socks5, socks5h (x-relay-proxy)");
  if (!RELAY_TOKEN) {
    console.warn("[edge-router-relay] RELAY_TOKEN is not set — the relay is open to anyone who can reach it.");
  }
});
