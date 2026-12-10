// Shared bounded-timeout JSON HTTP client for EdgeRouter search drivers.

export const SEARCH_REQUEST_TIMEOUT_MS = 8_000;

export async function postSearchJson<T = Record<string, any>>(
  endpoint: string,
  payload: unknown,
  headers: Record<string, string>,
  providerLabel: string,
  includeErrorBody = false,
): Promise<T> {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(SEARCH_REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    if (includeErrorBody) {
      const detail = await response.text().catch(() => "");
      throw new Error(`${providerLabel} HTTP error ${response.status}: ${detail}`);
    }
    throw new Error(`${providerLabel} HTTP ${response.status}`);
  }

  return (await response.json()) as T;
}
