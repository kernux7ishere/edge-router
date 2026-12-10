// Shared Server-Sent Events (SSE) transform pipeline and common adapter helpers.

export const SHARED_TEXT_ENCODER = new TextEncoder();

export const SSE_RESPONSE_HEADERS: Readonly<Record<string, string>> = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache",
  Connection: "keep-alive",
};

const DONE_FRAME = SHARED_TEXT_ENCODER.encode("data: [DONE]\n\n");

export function encodeSseData(payload: string): Uint8Array {
  return SHARED_TEXT_ENCODER.encode(`data: ${payload}\n\n`);
}

export function encodeSseEvent(event: string, payload: unknown): Uint8Array {
  return SHARED_TEXT_ENCODER.encode(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
}

export type SseDataTransformOptions = {
  /** Called for every non-`[DONE]` `data:` payload; return encoded/string SSE frame(s) or null to skip. */
  onData: (
    data: string,
    emit: (chunk: string | Uint8Array) => void,
  ) => void;
  /** Called when upstream emits `data: [DONE]`. Return true if custom termination was already emitted. */
  onDone?: (emit: (chunk: string | Uint8Array) => void) => boolean | void;
  /** Called on stream EOF before optional automatic `[DONE]` emission. */
  onFlush?: (emit: (chunk: string | Uint8Array) => void) => void;
  /** Called once in finally-like manner when the stream completes or errors. */
  onFinalize?: () => void;
  /** Whether to automatically ensure `data: [DONE]\n\n` is emitted exactly once (default: true). */
  autoDone?: boolean;
};

/**
 * Backpressure-safe `TransformStream` that splits incoming UTF-8 bytes into SSE `data:`
 * payloads, flushes trailing bytes on EOF, and deduplicates `[DONE]` frames.
 */
export function createSseDataTransformStream(
  options: SseDataTransformOptions,
): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const autoDone = options.autoDone !== false;
  let pending = "";
  let doneEmitted = false;
  let finalized = false;

  const finalizeOnce = () => {
    if (finalized) return;
    finalized = true;
    options.onFinalize?.();
  };

  const makeEmitter = (controller: TransformStreamDefaultController<Uint8Array>) => (
    chunk: string | Uint8Array,
  ) => {
    controller.enqueue(typeof chunk === "string" ? SHARED_TEXT_ENCODER.encode(chunk) : chunk);
  };

  const handleLine = (rawLine: string, controller: TransformStreamDefaultController<Uint8Array>) => {
    const line = rawLine.trim();
    if (!line || line.charCodeAt(0) === 58 /* ':' */ || !line.startsWith("data:")) return;

    const payload = line.slice(5).trimStart();
    const emit = makeEmitter(controller);

    if (payload === "[DONE]") {
      const handled = options.onDone?.(emit);
      if (autoDone && !handled && !doneEmitted) {
        doneEmitted = true;
        controller.enqueue(DONE_FRAME);
      }
      return;
    }

    options.onData(payload, emit);
  };

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      try {
        pending += decoder.decode(chunk, { stream: true });
        let start = 0;
        let nl = pending.indexOf("\n", start);
        while (nl !== -1) {
          handleLine(pending.slice(start, nl), controller);
          start = nl + 1;
          nl = pending.indexOf("\n", start);
        }
        pending = start > 0 ? pending.slice(start) : pending;
      } catch (err) {
        finalizeOnce();
        throw err;
      }
    },
    flush(controller) {
      try {
        const tail = pending + decoder.decode();
        pending = "";
        if (tail.trim()) {
          for (const line of tail.split("\n")) handleLine(line, controller);
        }
        const emit = makeEmitter(controller);
        options.onFlush?.(emit);
        if (autoDone && !doneEmitted) {
          doneEmitted = true;
          controller.enqueue(DONE_FRAME);
        }
      } finally {
        finalizeOnce();
      }
    },
  });
}

/** Strips EdgeRouter-only extension fields before forwarding an OpenAI JSON request upstream. */
export function stripGatewayRequestFields(
  request: Record<string, unknown>,
): Record<string, unknown> {
  const {
    routing_strategy: _rs,
    output_style: _os,
    enable_search: _es,
    search_provider: _sp,
    fallbacks: _fb,
    compression: _cp,
    ...clean
  } = request;
  return clean;
}

export function randomShortId(prefix: string): string {
  return `${prefix}${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}
