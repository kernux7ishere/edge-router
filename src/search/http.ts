// Bounded-timeout JSON transport and shared helpers for EdgeRouter search & fetch drivers.

export const SEARCH_REQUEST_TIMEOUT_MS = 8_000;

export interface JsonPostOptions {
  url: string;
  body: unknown;
  headers?: Record<string, string>;
  label: string;
  withBodyOnError?: boolean;
  timeoutMs?: number;
}

export async function sendJsonPost<T>(opts: JsonPostOptions): Promise<T> {
  const res = await fetch(opts.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...opts.headers },
    body: JSON.stringify(opts.body),
    signal: AbortSignal.timeout(opts.timeoutMs ?? SEARCH_REQUEST_TIMEOUT_MS),
  });

  if (!res.ok) {
    if (opts.withBodyOnError) {
      const snippet = await res.text().catch(() => "");
      throw new Error(`${opts.label} HTTP error ${res.status}: ${snippet}`);
    }
    throw new Error(`${opts.label} HTTP ${res.status}`);
  }

  return (await res.json()) as T;
}

export function postSearchJson<T = Record<string, unknown>>(
  endpoint: string,
  payload: unknown,
  headers: Record<string, string>,
  providerLabel: string,
  includeErrorBody = false,
): Promise<T> {
  return sendJsonPost<T>({
    url: endpoint,
    body: payload,
    headers,
    label: providerLabel,
    withBodyOnError: includeErrorBody,
  });
}

export function extractMarkdownHeading(markdown: string, preferredTitle?: unknown): string {
  if (typeof preferredTitle === "string" && preferredTitle.trim()) {
    return preferredTitle.trim().slice(0, 80);
  }
  const lines = markdown.split("\n");
  const headingLine = lines.find((ln) => ln.trimStart().startsWith("#")) ?? lines[0] ?? "";
  const cleaned = headingLine.replace(/^#+\s*/, "").trim().slice(0, 80);
  return cleaned || "Web Content";
}
