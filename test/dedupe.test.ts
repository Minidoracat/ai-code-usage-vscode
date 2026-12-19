import assert from "node:assert/strict";
import { test } from "node:test";
import { dedupeRecords } from "../src/domain/dedupe";
import type { UsageRecord } from "../src/domain/types";

const copy = (tokens: UsageRecord["tokens"]): UsageRecord => ({
  provider: "claude",
  sessionId: "s",
  startedAt: "2026-05-01T00:00:00.000Z",
  observedAt: "2026-05-01T00:00:00.000Z",
  tokens,
  dedupeKey: "k",
  source: { sourcePath: "x", sourceKind: "jsonl", parserVersion: "test", readAt: "2026-05-01T00:00:00.000Z" },
});

test("dedupe keeps the copy with the 1h cache-write split when totals tie, in either order", () => {
  const unsplit = copy({ input: 1, cacheWrite5m: 100 });
  const split = copy({ input: 1, cacheWrite5m: 40, cacheWrite1h: 60 });
  for (const records of [[unsplit, split], [split, unsplit]]) {
    dedupeRecords(records);
    assert.deepEqual(records, [split]);
  }
});
