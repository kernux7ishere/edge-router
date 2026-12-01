import { afterEach, describe, expect, it } from "vitest";
import { tunnel } from "../workers/agy-egress/tunnel";
import { concatBytes } from "../workers/agy-egress/http";

interface FakeSocket {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  opened: Promise<unknown>;
  closed: Promise<void>;
  close: () => Promise<void>;
  startTls: (options?: unknown) => FakeSocket;
  writes: Uint8Array[];
}

function streamFromBytes(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function fakeSocket(readable: ReadableStream<Uint8Array>, secure?: FakeSocket): FakeSocket {
  const writes: Uint8Array[] = [];
  const socket: FakeSocket = {
    readable,
    writable: new WritableStream<Uint8Array>({
      write(chunk) {
        writes.push(chunk);
      },
    }),
    opened: Promise.resolve({}),
    closed: Promise.resolve(),
    close: async () => {},
    startTls: () => {
      if (!secure) throw new Error("startTls called without a secure socket");
      return secure;
    },
    writes,
  };
  return socket;
}

function installConnect(factory: () => FakeSocket): void {
  (globalThis as any).__AGY_TEST_CONNECT__ = factory;
}

function sentText(chunks: Uint8Array[]): string {
  return new TextDecoder().decode(chunks.reduce((acc, chunk) => concatBytes(acc, chunk), new Uint8Array()));
}

afterEach(() => {
  delete (globalThis as any).__AGY_TEST_CONNECT__;
});

describe("agy-egress tunnel", () => {
  it("CONNECTs through an HTTP proxy and streams a chunked response", async () => {
    const secure = fakeSocket(
      streamFromBytes(
        bytes("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Type: text/event-stream\r\n\r\nd\r\ndata: hello\r\n\r\n0\r\n\r\n")
      )
    );
    const proxySide = fakeSocket(
      streamFromBytes(bytes("HTTP/1.1 200 Connection established\r\n\r\n")),
      secure
    );
    installConnect(() => proxySide);

    const request = new Request(
      "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
      {
        method: "POST",
        headers: { Authorization: "Bearer token", "Content-Type": "application/json" },
        body: '{"hello":"world"}',
      }
    );

    const response = await tunnel(request, new URL(request.url), {
      protocol: "http",
      hostname: "proxy.example.com",
      port: 8080,
    });

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("data: hello\r\n");

    const connectRequest = sentText(proxySide.writes);
    expect(connectRequest).toContain(
      "CONNECT daily-cloudcode-pa.googleapis.com:443 HTTP/1.1"
    );

    const upstreamRequest = sentText(secure.writes);
    expect(upstreamRequest).toContain(
      "POST /v1internal:streamGenerateContent?alt=sse HTTP/1.1"
    );
    expect(upstreamRequest).toContain("host: daily-cloudcode-pa.googleapis.com");
    expect(upstreamRequest).toContain("content-length: 17");
    expect(upstreamRequest).not.toContain("transfer-encoding");
    expect(upstreamRequest).toContain('{"hello":"world"}');
  });

  it("streams large request bodies with chunked framing", async () => {
    const secure = fakeSocket(
      streamFromBytes(bytes("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok"))
    );
    const proxySide = fakeSocket(
      streamFromBytes(bytes("HTTP/1.1 200 Connection established\r\n\r\n")),
      secure
    );
    installConnect(() => proxySide);

    const large = "x".repeat(300 * 1024);
    const request = new Request("https://daily-cloudcode-pa.googleapis.com/v1internal:generateContent", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: large,
    });

    const response = await tunnel(request, new URL(request.url), {
      protocol: "http",
      hostname: "proxy.example.com",
      port: 8080,
    });

    expect(await response.text()).toBe("ok");
    const upstreamRequest = sentText(secure.writes);
    expect(upstreamRequest).toContain("transfer-encoding: chunked");
    expect(upstreamRequest).not.toContain("content-length:");
    expect(upstreamRequest).toContain(large);
  });

  it("completes a SOCKS5 handshake and reads a content-length response", async () => {
    const socksReply = new Uint8Array([
      0x05, 0x00, // greeting reply: no auth
      0x05, 0x00, 0x00, 0x01, 0x7f, 0x00, 0x00, 0x01, 0x00, 0x00, // CONNECT reply
    ]);
    const secure = fakeSocket(
      streamFromBytes(bytes("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok"))
    );
    const proxySide = fakeSocket(streamFromBytes(socksReply), secure);
    installConnect(() => proxySide);

    const request = new Request("https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist", {
      method: "POST",
      headers: { Authorization: "Bearer token", "Content-Type": "application/json" },
      body: '{"metadata":{}}',
    });

    const response = await tunnel(request, new URL(request.url), {
      protocol: "socks5h",
      hostname: "proxy.example.com",
      port: 1080,
      username: "user",
      password: "pass",
    });

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ok");
    expect(sentText(secure.writes)).toContain(
      "POST /v1internal:loadCodeAssist HTTP/1.1"
    );
  });

  it("decodes gzip responses even though we ask for identity", async () => {
    const plain = bytes("data: compressed\r\n\r\n");
    const gzipped = new Uint8Array(
      await new Response(
        new Blob([plain]).stream().pipeThrough(new CompressionStream("gzip"))
      ).arrayBuffer()
    );

    const head = bytes(
      `HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: ${gzipped.length}\r\n\r\n`
    );
    const wire = concatBytes(head, gzipped);

    const secure = fakeSocket(streamFromBytes(wire));
    const proxySide = fakeSocket(
      streamFromBytes(bytes("HTTP/1.1 200 Connection established\r\n\r\n")),
      secure
    );
    installConnect(() => proxySide);

    const request = new Request("https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent", {
      method: "POST",
      body: "{}",
    });

    const response = await tunnel(request, new URL(request.url), {
      protocol: "http",
      hostname: "proxy.example.com",
      port: 8080,
    });

    expect(response.headers.get("content-encoding")).toBeNull();
    expect(await response.text()).toBe("data: compressed\r\n\r\n");
  });
});
