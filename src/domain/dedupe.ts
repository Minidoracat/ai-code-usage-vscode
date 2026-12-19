import { tokenTotal } from "./math";
import type { UsageRecord } from "./types";

/**
 * Collapses records sharing a dedupeKey (copies of one API response) in place,
 * from `start` on. The survivor takes the first copy's slot so order stays
 * stable; records without a key are never merged.
 */
export function dedupeRecords(records: UsageRecord[], start = 0): void {
  const slots = new Map<string, number>();
  let write = start;
  for (let read = start; read < records.length; read += 1) {
    const record = records[read]!;
    const slot = record.dedupeKey === undefined ? undefined : slots.get(record.dedupeKey);
    if (slot === undefined) {
      if (record.dedupeKey !== undefined) {
        slots.set(record.dedupeKey, write);
      }
      records[write++] = record;
    } else if (replaces(record, records[slot]!)) {
      records[slot] = record;
    }
  }
  records.length = write;
}

/** Larger total wins (final streaming snapshot), then the 1h cache-write split, then the earlier copy, then the smaller session id. */
function replaces(candidate: UsageRecord, kept: UsageRecord): boolean {
  const diff = tokenTotal(candidate.tokens) - tokenTotal(kept.tokens);
  if (diff !== 0) {
    return diff > 0;
  }
  // A copy without the TTL split books every cache write as 5m; keep the one that has it.
  const ttlDiff = (candidate.tokens.cacheWrite1h ?? 0) - (kept.tokens.cacheWrite1h ?? 0);
  if (ttlDiff !== 0) {
    return ttlDiff > 0;
  }
  const candidateAt = candidate.startedAt ?? candidate.observedAt;
  const keptAt = kept.startedAt ?? kept.observedAt;
  if (candidateAt !== keptAt) {
    return candidateAt < keptAt;
  }
  // Cache order follows shard rewrites, so position must not decide which session keeps the usage.
  return (candidate.sessionId ?? "") < (kept.sessionId ?? "");
}
