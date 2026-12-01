import { connect } from "cloudflare:sockets";
import {
  EMPTY,
  buildHttpConnectRequest,
  buildSocks5Auth,
  buildSocks5ConnectRequest,
  buildSocks5Greeting,
  concatBytes,
  encodeChunk,
  type ProxyConfig,
} from "./http";

const TARGET_PORT = 443;

const STRIP_REQUEST_HEADERS = [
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
  "expect",
  "x-agy-proxy",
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
];

const STRIP_RESPONSE_HEADERS = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];

class SocketReader {
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private buffer: Uint8Array = EMPTY;

  constructor(stream: ReadableStream<Uint8Array>) {
    this.reader = stream.getReader();
  }

  release(): void {
    try {
      this.reader.releaseLock();
    } catch {
      // already released
    }
  }

  private async fill(): Promise<boolean> {
    const { value, done } = await this.reader.read();
    if (done) return false;
    if (value && value.length > 0) this.buffer = concatBytes(this.buffer, value);
    return true;
  }

  async readExact(size: number): Promise<Uint8Array> {
    while (this.buffer.length < size) {
      if (!(await this.fill())) throw new Error("unexpected EOF from upstream");
    }
    const out = this.buffer.subarray(0, size);
    this.buffer = this.buffer.subarray(size);
    return out;
  }

  async readLine(limit = 64 * 1024): Promise<string> {
    for (;;) {
      const index = indexOfCrlf(this.buffer);
      if (index >= 0) {
        const line = this.buffer.subarray(0, index);
        this.buffer = this.buffer.subarray(index + 2);
        return new TextDecoder().decode(line);
      }
      if (this.buffer.length > limit) throw new Error("upstream header line too long");
      if (!(await this.fill())) throw new Error("unexpected EOF while reading a line");
    }
  }

  async readHeaderBlock(limit = 64 * 1024): Promise<Uint8Array> {
    for (;;) {
      const end = indexOfDoubleCrlf(this.buffer);
      if (end >= 0) {
        const block = this.buffer.subarray(0, end + 4);
        this.buffer = this.buffer.subarray(end + 4);
        return block;
      }
      if (this.buffer.length > limit) throw new Error("upstream header block too large");
      if (!(await this.fill())) throw new Error("unexpected EOF while reading headers");
    }
  }

  async readSome(): Promise<Uint8Array | null> {
    for (;;) {
      if (this.buffer.length > 0) {
        const out = this.buffer;
        this.buffer = EMPTY;
        return out;
      }
      const { value, done } = await this.reader.read();
      if (done) return null;
      if (value && value.length > 0) return value;
    }
  }
}

function indexOfCrlf(bytes: Uint8Array): number {
  for (let i = 0; i + 1 < bytes.length; i++) {
    if (bytes[i] === 0x0d && bytes[i + 1] === 0x0a) return i;
  }
  return -1;
}

function indexOfDoubleCrlf(bytes: Uint8Array): number {
  for (let i = 0; i + 3 < bytes.length; i++) {
    if (
      bytes[i] === 0x0d &&
      bytes[i + 1] === 0x0a &&
      bytes[i + 2] === 0x0d &&
      bytes[i + 3] === 0x0a
    ) {
      return i;
    }
  }
  return -1;
}

/**
 * Opens a TCP connection to the proxy, completes the CONNECT/SOCKS5 handshake
 * and upgrades the socket to TLS for the Antigravity host.
 */
async function openTunnel(targetHost: string, proxy: ProxyConfig): Promise<Socket> {
  const socket = connect(
    { hostname: proxy.hostname, port: proxy.port },
    { secureTransport: "starttls", allowHalfOpen: true }
  );
  await socket.opened;

  const reader = new SocketReader(socket.readable as ReadableStream<Uint8Array>);
  const writer = socket.writable.getWriter();

  try {
    if (proxy.protocol === "http") {
      await writer.write(buildHttpConnectRequest(targetHost, TARGET_PORT, proxy));
      const block = new TextDecoder().decode(await reader.readHeaderBlock());
      const statusLine = block.split("\r\n", 1)[0];
      const status = Number(statusLine.split(" ")[1]);
      if (status !== 200) {
        throw new Error(`HTTP proxy CONNECT failed: ${statusLine}`);
      }
    } else {
      await writer.write(buildSocks5Greeting(proxy));
      const method = await reader.readExact(2);
      if (method[0] !== 0x05) throw new Error("SOCKS5 proxy returned an invalid version");
      if (method[1] === 0xff) throw new Error("SOCKS5 proxy rejected all auth methods");
      if (method[1] === 0x02) {
        await writer.write(buildSocks5Auth(proxy));
        const auth = await reader.readExact(2);
        if (auth[0] !== 0x01 || auth[1] !== 0x00) {
          throw new Error("SOCKS5 proxy authentication failed");
        }
      } else if (method[1] !== 0x00) {
        throw new Error(`SOCKS5 proxy uses an unsupported auth method: ${method[1]}`);
      }

      await writer.write(buildSocks5ConnectRequest(targetHost, TARGET_PORT));
      const head = await reader.readExact(4);
      if (head[0] !== 0x05 || head[1] !== 0x00) {
        throw new Error(`SOCKS5 CONNECT failed with code ${head[1]}`);
      }
      const addressType = head[3];
      if (addressType === 0x01) {
        await reader.readExact(4);
      } else if (addressType === 0x03) {
        const length = (await reader.readExact(1))[0];
        await reader.readExact(length);
      } else if (addressType === 0x04) {
        await reader.readExact(16);
      } else {
        throw new Error(`SOCKS5 proxy returned an unknown address type: ${addressType}`);
      }
      await reader.readExact(2);
    }
  } finally {
    reader.release();
    try {
      writer.releaseLock();
    } catch {
      // already released
    }
  }

  return socket.startTls({ expectedServerHostname: targetHost });
}

const SMALL_BODY_LIMIT = 256 * 1024;

type PreparedBody = { bytes: Uint8Array } | { stream: ReadableStream<Uint8Array> };

function concatAll(chunks: Uint8Array[], total: number): Uint8Array {
  if (chunks.length === 0) return EMPTY;
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/**
 * Reads up to SMALL_BODY_LIMIT bytes. Small bodies (OAuth forms, chat JSON)
 * are replayed with an exact `content-length`, which is more compatible than
 * chunked framing; anything larger keeps streaming with `transfer-encoding`.
 */
async function prepareBody(body: ReadableStream<Uint8Array>): Promise<PreparedBody> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) {
      try {
        reader.releaseLock();
      } catch {
        // already released
      }
      return { bytes: concatAll(chunks, total) };
    }
    if (value && value.length > 0) {
      chunks.push(value);
      total += value.length;
      if (total > SMALL_BODY_LIMIT) return { stream: replayStream(chunks, reader) };
    }
  }
}

function replayStream(
  prefix: Uint8Array[],
  reader: ReadableStreamDefaultReader<Uint8Array>
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of prefix) controller.enqueue(chunk);
    },
    async pull(controller) {
      const { value, done } = await reader.read();
      if (done) {
        try {
          reader.releaseLock();
        } catch {
          // already released
        }
        controller.close();
        return;
      }
      if (value && value.length > 0) controller.enqueue(value);
    },
    cancel() {
      try {
        void reader.cancel();
      } catch {
        // already released
      }
    },
  });
}

async function writeChunkedRequestBody(
  body: ReadableStream<Uint8Array>,
  writer: WritableStreamDefaultWriter<Uint8Array>
): Promise<void> {
  const reader = body.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.length > 0) await writer.write(encodeChunk(value));
    }
    await writer.write(encodeChunk(EMPTY));
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // already released
    }
  }
}

export async function tunnel(request: Request, url: URL, proxy: ProxyConfig): Promise<Response> {
  if (url.protocol !== "https:") {
    throw new Error("agy-egress only tunnels https targets");
  }

  const targetHost = url.hostname;
  const secure = await openTunnel(targetHost, proxy);
  const writer = secure.writable.getWriter();
  const reader = new SocketReader(secure.readable as ReadableStream<Uint8Array>);

  const headerMap = new Map<string, string>();
  request.headers.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (!STRIP_REQUEST_HEADERS.includes(lower)) headerMap.set(lower, value);
  });

  const hasBody = request.body !== null && request.method !== "GET" && request.method !== "HEAD";
  const prepared: PreparedBody | null =
    hasBody && request.body ? await prepareBody(request.body) : null;
  const bufferedBytes = prepared && "bytes" in prepared ? prepared.bytes : null;

  headerMap.set("host", targetHost);
  headerMap.set("connection", "close");
  headerMap.set("accept-encoding", "identity");
  if (bufferedBytes) {
    headerMap.delete("transfer-encoding");
    headerMap.set("content-length", String(bufferedBytes.length));
  } else if (prepared && "stream" in prepared) {
    headerMap.delete("content-length");
    headerMap.set("transfer-encoding", "chunked");
  } else if (request.method !== "GET" && request.method !== "HEAD") {
    headerMap.delete("transfer-encoding");
    headerMap.set("content-length", "0");
  }

  const path = `${url.pathname}${url.search}`;
  const lines = [`${request.method} ${path} HTTP/1.1`];
  for (const [name, value] of headerMap) lines.push(`${name}: ${value}`);
  lines.push("", "");
  await writer.write(new TextEncoder().encode(lines.join("\r\n")));

  if (bufferedBytes) {
    if (bufferedBytes.length > 0) await writer.write(bufferedBytes);
  } else if (prepared && "stream" in prepared) {
    await writeChunkedRequestBody(prepared.stream, writer);
  }

  let statusLine = await reader.readLine();
  let status = 0;
  let statusText = "";
  let responseHeaders = new Headers();

  for (;;) {
    const match = /^HTTP\/1\.[01]\s+(\d{3})\s*(.*)$/.exec(statusLine);
    if (!match) throw new Error(`Invalid upstream status line: ${statusLine}`);
    status = Number(match[1]);
    statusText = match[2] || "";

    responseHeaders = new Headers();
    for (;;) {
      const line = await reader.readLine();
      if (line === "") break;
      const separator = line.indexOf(":");
      if (separator <= 0) continue;
      const name = line.slice(0, separator).trim().toLowerCase();
      const value = line.slice(separator + 1).trim();
      if (name) responseHeaders.append(name, value);
    }

    if (status >= 100 && status < 200) {
      statusLine = await reader.readLine();
      continue;
    }
    break;
  }

  const transferEncoding = (responseHeaders.get("transfer-encoding") || "").toLowerCase();
  const chunked = transferEncoding.includes("chunked");

  for (const name of STRIP_RESPONSE_HEADERS) responseHeaders.delete(name);

  const contentLengthHeader = responseHeaders.get("content-length");
  const parsedLength = contentLengthHeader !== null ? Number(contentLengthHeader) : null;
  const contentLength =
    parsedLength !== null && Number.isFinite(parsedLength) && parsedLength >= 0
      ? parsedLength
      : null;

  if (chunked) responseHeaders.delete("content-length");

  const bodyAllowed = status !== 204 && status !== 304 && request.method !== "HEAD";
  if (!bodyAllowed) {
    await closeQuietly(secure, writer);
    return new Response(null, { status, statusText, headers: responseHeaders });
  }

  let chunkRemaining = 0;
  let remaining = chunked ? null : contentLength;

  const rawBody = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (chunked) {
          if (chunkRemaining === 0) {
            const line = await reader.readLine();
            const size = parseInt(line.split(";")[0].trim(), 16);
            if (!Number.isFinite(size)) throw new Error(`Invalid chunk size: ${line}`);
            if (size === 0) {
              // Drain optional trailers.
              for (;;) {
                const trailer = await reader.readLine();
                if (trailer === "") break;
              }
              await closeQuietly(secure, writer);
              controller.close();
              return;
            }
            chunkRemaining = size;
          }
          const data = await reader.readExact(Math.min(chunkRemaining, 16 * 1024));
          chunkRemaining -= data.length;
          if (chunkRemaining === 0) await reader.readExact(2);
          controller.enqueue(data);
          return;
        }

        if (remaining !== null) {
          if (remaining <= 0) {
            await closeQuietly(secure, writer);
            controller.close();
            return;
          }
          const data = await reader.readExact(Math.min(remaining, 16 * 1024));
          remaining -= data.length;
          controller.enqueue(data);
          return;
        }

        const data = await reader.readSome();
        if (!data) {
          await closeQuietly(secure, writer);
          controller.close();
          return;
        }
        controller.enqueue(data);
      } catch (error) {
        await closeQuietly(secure, writer);
        controller.error(error);
      }
    },
    async cancel() {
      await closeQuietly(secure, writer);
    },
  });

  // We ask for `accept-encoding: identity`, but Google's frontends sometimes
  // compress anyway. Ours is a raw byte pipe, so decode here rather than let a
  // stale `content-encoding` reach the caller and be decoded twice (or not at
  // all). Brotli (`br`) stays untouched: Workers only ships gzip/deflate
  // decoders, and we never advertise `br` upstream.
  const contentEncoding = (responseHeaders.get("content-encoding") || "").trim().toLowerCase();
  const decompressFormat =
    contentEncoding === "gzip" || contentEncoding === "x-gzip"
      ? "gzip"
      : contentEncoding === "deflate"
        ? "deflate"
        : "";

  let body: ReadableStream<Uint8Array> = rawBody;
  if (decompressFormat) {
    body = rawBody.pipeThrough(
      new DecompressionStream(
        decompressFormat as ConstructorParameters<typeof DecompressionStream>[0]
      )
    );
    responseHeaders.delete("content-encoding");
    responseHeaders.delete("content-length");
  }

  return new Response(body, { status, statusText, headers: responseHeaders });
}

async function closeQuietly(
  socket: Socket,
  writer?: WritableStreamDefaultWriter<Uint8Array>
): Promise<void> {
  try {
    writer?.releaseLock();
  } catch {
    // already released
  }
  try {
    await socket.close();
  } catch {
    // already closed
  }
}
