// Candidate ordering strategies for EdgeRouter multi-provider routing.

import type { RoutingStrategy } from "@/types/provider";
import { getTtft } from "./latency";

export type TargetCandidate = {
  provider: string;
  model: string;
  weight?: number;
  priority?: number;
  cost?: number;
};

type SessionPin = {
  provider: string;
  model: string;
  expiresAt: number;
};

const MAX_SESSION_ENTRIES = 2000;
const MAX_COUNTER_ENTRIES = 2048;
const SESSION_TTL_MS = 10 * 60 * 1000;
const DEFAULT_PRIORITY = 999;

const hitCounters = new Map<string, number>();
const sessionPins = new Map<string, SessionPin>();
let rrCursor = 0;
let lastGoodTarget: { provider: string; model: string } | null = null;

function counterKey(c: TargetCandidate): string {
  return `${c.provider}:${c.model}`;
}

/** Moves the element at `index` to position 0 in a single copy without mutating `list`. */
function promoteAt<T>(list: readonly T[], index: number): T[] {
  if (index <= 0) return list.slice();
  const out = new Array<T>(list.length);
  out[0] = list[index];
  for (let i = 0; i < index; i++) out[i + 1] = list[i];
  for (let i = index + 1; i < list.length; i++) out[i] = list[i];
  return out;
}

/** Moves two distinct indices (`first`, `second`) to positions 0 and 1 in one pass. */
function promotePair<T>(list: readonly T[], first: number, second: number): T[] {
  const out = new Array<T>(list.length);
  out[0] = list[first];
  out[1] = list[second];
  let cursor = 2;
  for (let i = 0; i < list.length; i++) {
    if (i !== first && i !== second) out[cursor++] = list[i];
  }
  return out;
}

function fisherYatesCopy<T>(list: readonly T[]): T[] {
  const copy = list.slice();
  for (let i = copy.length - 1; i > 0; i--) {
    const swap = Math.floor(Math.random() * (i + 1));
    const tmp = copy[i];
    copy[i] = copy[swap];
    copy[swap] = tmp;
  }
  return copy;
}

function trimSessionPins(now: number): void {
  if (sessionPins.size <= MAX_SESSION_ENTRIES) return;
  // Map iterates in insertion order; because TTL is constant, oldest/expired entries sit at the front.
  for (const [id, pin] of sessionPins) {
    if (pin.expiresAt <= now || sessionPins.size > MAX_SESSION_ENTRIES) {
      sessionPins.delete(id);
    } else {
      break;
    }
  }
}

export function applyRoutingStrategy(
  candidates: TargetCandidate[],
  strategy: RoutingStrategy | string,
  sessionId?: string,
): TargetCandidate[] {
  const count = candidates?.length ?? 0;
  if (count <= 1) return candidates;

  switch (strategy) {
    case "priority": {
      const explicit = candidates.some((c) => c.priority !== undefined);
      return explicit
        ? candidates.slice().sort((a, b) => (a.priority ?? DEFAULT_PRIORITY) - (b.priority ?? DEFAULT_PRIORITY))
        : candidates.slice();
    }

    case "auto-combo":
    case "latency": {
      // Pre-fetch TTFT once per candidate so sorting avoids repeated Map lookups.
      const decorated = candidates.map((item, idx) => ({
        item,
        ttft: getTtft(item.provider),
        prio: item.priority ?? DEFAULT_PRIORITY,
        idx,
      }));
      decorated.sort((a, b) => {
        if (a.ttft !== undefined && b.ttft !== undefined && a.ttft !== b.ttft) return a.ttft - b.ttft;
        if (a.ttft !== undefined && b.ttft === undefined) return -1;
        if (a.ttft === undefined && b.ttft !== undefined) return 1;
        return a.prio - b.prio || a.idx - b.idx;
      });
      return decorated.map((d) => d.item);
    }

    case "round-robin": {
      const start = rrCursor % count;
      rrCursor = (start + 1) % count;
      if (start === 0) return candidates.slice();
      return candidates.slice(start).concat(candidates.slice(0, start));
    }

    case "p2c": {
      const firstIdx = Math.floor(Math.random() * count);
      const secondIdx = (firstIdx + 1 + Math.floor(Math.random() * (count - 1))) % count;
      const load1 = hitCounters.get(counterKey(candidates[firstIdx])) ?? 0;
      const load2 = hitCounters.get(counterKey(candidates[secondIdx])) ?? 0;
      return load1 <= load2
        ? promotePair(candidates, firstIdx, secondIdx)
        : promotePair(candidates, secondIdx, firstIdx);
    }

    case "least-used":
      return candidates
        .slice()
        .sort((a, b) => (hitCounters.get(counterKey(a)) ?? 0) - (hitCounters.get(counterKey(b)) ?? 0));

    case "cost":
    case "lowest-cost":
      return candidates.slice().sort((a, b) => {
        const diff = (a.cost ?? 0) - (b.cost ?? 0);
        return diff !== 0 ? diff : (a.priority ?? DEFAULT_PRIORITY) - (b.priority ?? DEFAULT_PRIORITY);
      });

    case "random":
      return fisherYatesCopy(candidates);

    case "weighted": {
      let total = 0;
      for (let i = 0; i < count; i++) total += candidates[i].weight || 1;
      let pick = Math.random() * total;
      let chosenIdx = 0;
      for (let i = 0; i < count; i++) {
        pick -= candidates[i].weight || 1;
        if (pick <= 0) {
          chosenIdx = i;
          break;
        }
      }
      return promoteAt(candidates, chosenIdx);
    }

    case "lkgp": {
      if (lastGoodTarget) {
        const idx = candidates.findIndex(
          (c) => c.provider === lastGoodTarget!.provider && c.model === lastGoodTarget!.model,
        );
        if (idx >= 0) return promoteAt(candidates, idx);
      }
      return candidates.slice();
    }

    case "session-affinity": {
      if (sessionId) {
        const pin = sessionPins.get(sessionId);
        if (pin && pin.expiresAt > Date.now()) {
          const idx = candidates.findIndex((c) => c.provider === pin.provider && c.model === pin.model);
          if (idx >= 0) return promoteAt(candidates, idx);
        }
      }
      return candidates.slice();
    }

    default:
      return candidates.slice();
  }
}

export function recordCandidateSuccess(candidate: TargetCandidate, sessionId?: string): void {
  const key = counterKey(candidate);
  if (!hitCounters.has(key) && hitCounters.size >= MAX_COUNTER_ENTRIES) {
    hitCounters.clear();
  }
  hitCounters.set(key, (hitCounters.get(key) ?? 0) + 1);
  lastGoodTarget = { provider: candidate.provider, model: candidate.model };

  if (sessionId) {
    const now = Date.now();
    // Delete first so re-inserting refreshes Map insertion order to newest.
    sessionPins.delete(sessionId);
    sessionPins.set(sessionId, {
      provider: candidate.provider,
      model: candidate.model,
      expiresAt: now + SESSION_TTL_MS,
    });
    trimSessionPins(now);
  }
}
