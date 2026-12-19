import { dedupeRecords } from "../domain/dedupe";
import type { AdapterImportResult } from "../domain/types";
import { JsonUsageAdapter } from "./JsonUsageAdapter";

/** Content blocks, streaming snapshots and copied transcripts repeat one response's usage. */
export class ClaudeUsageAdapter extends JsonUsageAdapter {
  public readonly provider = "claude" as const;

  protected override async readFile(filePath: string, result: AdapterImportResult, readAt: string): Promise<void> {
    const start = result.records.length;
    await super.readFile(filePath, result, readAt);
    for (let index = start; index < result.records.length; index += 1) {
      const record = result.records[index]!;
      const key = responseKey(record.raw);
      if (key !== undefined) {
        record.dedupeKey = key;
      }
    }
    dedupeRecords(result.records, start);
  }
}

/**
 * Identity of the API response a transcript line reports usage for. Claude Code
 * copies responses into other sessions' transcripts, so the session is not part
 * of it. Undefined for rows without both ids (plain JSON exports, older
 * transcripts): those are never merged, because nothing proves they are the
 * same response.
 */
function responseKey(row: unknown): string | undefined {
  if (typeof row !== "object" || row === null || !("type" in row) || row.type !== "assistant" || !("requestId" in row) || !("message" in row)) {
    return undefined;
  }
  // Keep aligned with normalizeTokens: only message.usage may supply tokens here.
  if ("tokens" in row || "usage" in row || "payload" in row) {
    return undefined;
  }
  const requestId = row.requestId;
  const message = row.message;
  if (typeof requestId !== "string" || !requestId || typeof message !== "object" || message === null || !("id" in message) || !("usage" in message)) {
    return undefined;
  }
  const messageId = message.id;
  if (typeof messageId !== "string" || !messageId || typeof message.usage !== "object" || message.usage === null || Array.isArray(message.usage)) {
    return undefined;
  }
  return JSON.stringify([messageId, requestId]);
}
