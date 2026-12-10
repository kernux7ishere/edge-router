// Deadline enforcement for upstream HTTP requests and SSE response streams.

export class UpstreamTimeout extends Error {
  constructor() {
    super("Upstream deadline exceeded");
    this.name = "UpstreamTimeout";
  }
}

function wrapStreamWithDeadline(
  response: Response,
  deadlinePromise: Promise<never>,
  abort: () => void,
  clearDeadline: () => void,
): Response {
  const reader = response.body!.getReader();
  const guardedBody = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await Promise.race([reader.read(), deadlinePromise]);
        if (chunk.done) {
          clearDeadline();
          reader.releaseLock();
          controller.close();
        } else {
          controller.enqueue(chunk.value);
        }
      } catch {
        clearDeadline();
        abort();
        void reader.cancel().catch(() => {});
        controller.error(new Error("Upstream stream interrupted"));
      }
    },
    cancel() {
      clearDeadline();
      abort();
      return reader.cancel().catch(() => {});
    },
  });

  return new Response(guardedBody, { status: response.status, headers: response.headers });
}

/**
 * Runs an upstream fetch task under a wall-clock deadline that continues guarding
 * SSE streams after headers arrive so stalled streams cannot hang the Worker.
 */
export async function withDeadline(
  task: (signal: AbortSignal) => Promise<Response>,
  timeoutMs: number,
): Promise<Response> {
  const ac = new AbortController();
  let expired = false;
  let timerId: ReturnType<typeof setTimeout> | undefined;

  const clearDeadline = () => {
    if (timerId !== undefined) {
      clearTimeout(timerId);
      timerId = undefined;
    }
  };

  const deadlinePromise = new Promise<never>((_, reject) => {
    timerId = setTimeout(() => {
      expired = true;
      ac.abort();
      reject(new UpstreamTimeout());
    }, timeoutMs);
  });
  // Suppress unhandled rejection when the race settles via the task branch.
  void deadlinePromise.catch(() => {});

  try {
    const response = await Promise.race([
      task(ac.signal).then(async (res) => {
        if (expired) {
          await res.body?.cancel().catch(() => {});
          throw new UpstreamTimeout();
        }
        return res;
      }),
      deadlinePromise,
    ]);

    const isSse = Boolean(response.body && response.headers.get("content-type")?.includes("text/event-stream"));
    if (!isSse) {
      clearDeadline();
      return response;
    }

    return wrapStreamWithDeadline(response, deadlinePromise, () => ac.abort(), clearDeadline);
  } catch (err) {
    clearDeadline();
    ac.abort();
    throw err;
  }
}

export function boundedInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(parsed)));
}

export function publicUpstreamError(status = 502): Response {
  return Response.json(
    {
      error: {
        type: "upstream_error",
        message: "Unable to complete the upstream provider request.",
        status,
      },
    },
    { status },
  );
}
