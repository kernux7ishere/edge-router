/**
 * In-memory per-provider latency model (EWMA of Time To First Token).
 *
 * The cascade measures `performance.now()` when the upstream response headers
 * arrive (streams) or when the body is fully read (JSON) and feeds the elapsed
 * time here. Each update is one Map lookup plus three arithmetic operations
 * (< 0.05 ms), there are no background ping requests, and the model is
 * per-isolate: a cold isolate simply has no data and keeps the configured
 * priority order until it learns something.
 *
 * Used by the "auto-combo" strategy and, while no latency data exists, the
 * combo's explicit priority order is kept unchanged.
 */

/** Smoothing: new samples count 30 %, the previous estimate 70 %. */
export const EWMA_ALPHA = 0.3;

const ewmaEwmaByProvider = new Map<string, number>();
const samplesByProvider = new Map<string, number>();

/** Record one TTFT measurement (ms) for a provider. */
export function recordTtft(providerId: string, measuredMs: number): void {
  if (!providerId || !Number.isFinite(measuredMs) || measuredMs < 0) return;
  const old = ewmaEwmaByProvider.get(providerId);
  const next = old === undefined ? measuredMs : 0.7 * old + 0.3 * measuredMs;
  ewmaEwmaByProvider.set(providerId, next);
  samplesByProvider.set(providerId, (samplesByProvider.get(providerId) || 0) + 1);
}

/** Current EWMA TTFT for a provider, or undefined when never measured. */
export function getTtft(providerId: string): number | undefined {
  return ewmaEwmaByProvider.get(providerId);
}

/** How many samples the EWMA is based on (0 = no data). */
export function getSampleCount(providerId: string): number {
  return samplesByProvider.get(providerId) || 0;
}

/** True when at least one provider in the list has latency data. */
export function hasLatencyData(providerIds: string[]): boolean {
  return providerIds.some((id) => ewmaEwmaByProvider.has(id));
}

/** Clears the model (tests). */
export function resetLatencyModel(): void {
  ewmaEwmaByProvider.clear();
  samplesByProvider.clear();
}
