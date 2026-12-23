import { promises as fs } from "node:fs";
import path from "node:path";
import type { AdapterImportResult, ImportIssue, SourceKind, SourceMeta, TokenBreakdown, UsageProvider, UsageRecord } from "../domain/types";
import { JsonUsageAdapter, jsonUsageParserVersion } from "./JsonUsageAdapter";
import type { UsageFileListResult, UsageFileParseOutcome } from "./JsonUsageAdapter";
import { isZstdPath, plainPath, streamJsonlLines, tailMatches } from "./jsonlStream";
import { codexArchivedSessionsPath, usageFileNameFilter } from "../services/SourceDetectionService";

const modelContextPaths = ["model", "message.model", "response.model", "payload.model", "payload.collaboration_mode.settings.model"];
const sessionIdPaths = ["sessionId", "session_id", "conversationId", "conversation_id", "uuid", "payload.id", "payload.session_id"];
// UUIDv7 ids start with their creation time, so the first 13 characters compare chronologically.
const timeOrderedIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-7/;
// Codex before 0.100 has no turn ids, but writes a fork's copied events in one burst (0-1 ms apart in samples).
// shortcut: misreads a copy that stalls longer, or a fork's own response this fast; compare with the parent file if that shows up.
const copiedEventMaxGapMs = 200;
// Codex 0.153+ writes a token_usage_record per response.
const usageRecordVersionPattern = /^(?:0\.(?:15[3-9]|1[6-9]\d|[2-9]\d\d)|[1-9]\d*\.\d+)\./;

type CodexFileContext = {
  /** The file's own thread: the id of its first session_meta. */
  threadId?: string;
  sessionId: string;
  currentModel?: string;
  models: Set<string>;
  lastTotalUsage?: CodexTokenCounts;
  /** Present once the file switched to token_usage_record; ids seen in this parse pass. */
  responseIds?: Set<string>;
  /** The thread was forked, so its cumulative total may start from the parent's. */
  forked?: boolean;
  /** Set while reading events copied from the parent: `true` once a turn id proves it, until then the latest event's time. */
  copied?: true | number;
};

/**
 * Resumable parse state for append-only Codex rollout files. Persisted in the
 * usage cache so a grown file only has its appended tail parsed. The context
 * carries everything line-order-dependent: the model set (for end-of-file
 * model backfill), the session id, the running total_token_usage needed for
 * delta computation, where a forked thread's own usage starts, and whether the
 * file switched to per-response token_usage_record lines (Codex writes one per
 * response, so the ids themselves are not persisted).
 */
export type CodexParseState = {
  parsedBytes: number;
  tailHash: string;
  lineCount: number;
  allowIncremental: boolean;
  context: {
    sessionId: string;
    currentModel?: string;
    models: string[];
    lastTotalUsage?: CodexTokenCounts;
    responseMode?: boolean;
    threadId?: string;
    forked?: boolean;
    copied?: true | number;
  };
};

type PendingCodexRecord = Omit<UsageRecord, "model"> & {
  model?: string;
};

type CodexTokenCounts = {
  input?: number;
  cachedInput?: number;
  cacheWrite?: number;
  output?: number;
};

export class CodexUsageAdapter extends JsonUsageAdapter {
  public readonly provider = "codex" as const;

  protected override isUsageFile(name: string): boolean {
    return usageFileNameFilter("codex")(name);
  }

  public override async listUsageFiles(options?: { usagePath?: string }): Promise<UsageFileListResult> {
    const listed = await super.listUsageFiles(options);
    await this.addArchivedSessions(listed);
    // Codex publishes one form before removing the other, so both can exist for a moment; the plain file wins, as in Codex.
    const paths = new Set(listed.files.map((file) => file.filePath));
    listed.files = listed.files.filter((file) => !isZstdPath(file.filePath) || !paths.has(plainPath(file.filePath)));
    return listed;
  }

  private async addArchivedSessions(listed: UsageFileListResult): Promise<void> {
    const archivedPath = listed.sourcePath ? codexArchivedSessionsPath(listed.sourcePath) : undefined;
    if (!archivedPath) {
      return;
    }
    try {
      if (!(await fs.stat(archivedPath)).isDirectory()) {
        return;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return; // Codex creates it on the first archive.
      }
    }
    // Each folder keeps its own file cap and limit warning, so a large archive cannot crowd out live sessions.
    const archived = await super.listUsageFiles({ usagePath: archivedPath });
    // A rollout archived between the two scans is listed in both folders; only the archived copy still exists.
    // Rollout names carry the thread id, so only they identify the same chat across folders.
    const archivedNames = new Set(archived.files.map((file) => path.basename(plainPath(file.filePath))).filter((name) => name.startsWith("rollout-")));
    listed.files = [...listed.files.filter((file) => !archivedNames.has(path.basename(plainPath(file.filePath)))), ...archived.files];
    listed.errors.push(...archived.errors);
    listed.sourceMeta.push(...archived.sourceMeta);
    const notEmptyDirectory = (warning: ImportIssue) => warning.code !== "empty_directory";
    listed.warnings.push(...archived.warnings.filter(notEmptyDirectory));
    if (listed.files.length > 0) {
      listed.warnings = listed.warnings.filter(notEmptyDirectory);
    }
  }

  protected override async readFile(filePath: string, result: AdapterImportResult, readAt: string): Promise<void> {
    if (sourceKind(filePath) !== "jsonl") {
      await super.readFile(filePath, result, readAt);
      return;
    }
    await this.parseJsonl(filePath, result, readAt, undefined);
  }

  public override async importUsageFileWithState(filePath: string, prior?: unknown, readAt = new Date().toISOString()): Promise<UsageFileParseOutcome> {
    if (sourceKind(filePath) !== "jsonl") {
      return { result: await this.importUsageFile(filePath, readAt) };
    }

    // A compressed rollout has no usable byte offsets; Codex never appends to it, so it is read whole.
    const resume = isZstdPath(filePath) ? undefined : validateCodexParseState(prior);
    if (resume && resume.allowIncremental && (await tailMatches(filePath, resume.parsedBytes, resume.tailHash))) {
      const appendedResult = this.emptyResult();
      const state = await this.parseJsonl(filePath, appendedResult, readAt, resume);
      if (state) {
        return { result: appendedResult, state, appended: true };
      }
      // The appended segment invalidated the resume context (e.g. a new model
      // appeared, changing the historical backfill); fall through to a full
      // parse with a fresh result.
    }

    const fullResult = this.emptyResult();
    const state = await this.parseJsonl(filePath, fullResult, readAt, undefined);
    return { result: fullResult, state };
  }

  private emptyResult(): AdapterImportResult {
    return { provider: this.provider, records: [], warnings: [], errors: [], sourceMeta: [] };
  }

  /**
   * Parses a rollout file, either fully (resume undefined) or from the byte
   * offset captured in `resume`. Returns the next parse state, or undefined
   * when a resumed parse turned out to be invalid and the caller must reparse
   * the whole file.
   */
  private async parseJsonl(
    filePath: string,
    result: AdapterImportResult,
    readAt: string,
    resume: CodexParseState | undefined,
  ): Promise<CodexParseState | undefined> {
    const meta = sourceMeta(filePath, "jsonl", readAt);
    result.sourceMeta.push(meta);
    const context: CodexFileContext = resume
      ? {
          threadId: resume.context.threadId,
          sessionId: resume.context.sessionId,
          currentModel: resume.context.currentModel,
          models: new Set(resume.context.models),
          lastTotalUsage: resume.context.lastTotalUsage ? { ...resume.context.lastTotalUsage } : undefined,
          responseIds: resume.context.responseMode ? new Set() : undefined,
          forked: resume.context.forked,
          copied: resume.context.copied,
        }
      : {
          sessionId: path.basename(plainPath(filePath), path.extname(plainPath(filePath))),
          models: new Set(),
        };
    const records: PendingCodexRecord[] = [];
    const handleLine = (line: string, lineNumber: number): void => {
      if (!line.trim() || isPrefilteredCodexLine(line)) {
        return;
      }
      const row = parseJsonLine(line, filePath, lineNumber, result, this.provider);
      if (row === undefined) {
        return;
      }
      this.addCodexRecord(row, filePath, meta, result, lineNumber, context, records);
    };

    let stream;
    try {
      stream = await streamJsonlLines(filePath, handleLine, {
        start: resume?.parsedBytes ?? 0,
        lineNumberBase: resume?.lineCount ?? 0,
      });
    } catch (error) {
      result.errors.push(issue("error", "file_unreadable", errorMessage(error), filePath, this.provider));
      return undefined;
    }

    // Parity with the previous reader, which emitted the unterminated last
    // line: process it in both full and resume mode so a crashed session's
    // final record still counts. A processed tail poisons incremental resume
    // (the completed line would be parsed a second time), so it disables it —
    // the next change then takes the idempotent full-reparse path.
    let processedPartialTail = false;
    if (stream.partialTail !== undefined) {
      handleLine(stream.partialTail, (resume?.lineCount ?? 0) + stream.lineCount + 1);
      processedPartialTail = true;
    }

    if (!resume && !stream.sawContent) {
      result.warnings.push(issue("warning", "empty_file", "Usage file is empty.", filePath, this.provider));
      return {
        parsedBytes: stream.parsedBytes,
        tailHash: stream.tailHash,
        lineCount: stream.lineCount,
        allowIncremental: true,
        context: serializeCodexContext(context),
      };
    }

    if (resume && !modelsUnchanged(resume.context.models, context.models)) {
      // Any change to the model set (including 0 -> 1) alters the model
      // backfill applied to records parsed earlier, so the whole file must be
      // reparsed for those records to come out right.
      return undefined;
    }

    const inferredModel = context.models.size === 1 ? [...context.models][0] : undefined;
    result.records.push(
      ...records.map((record) => ({
        ...record,
        model: record.model ?? inferredModel,
        sessionId: record.sessionId ?? context.sessionId,
      })),
    );

    return {
      parsedBytes: stream.parsedBytes,
      tailHash: stream.tailHash,
      lineCount: (resume?.lineCount ?? 0) + stream.lineCount,
      allowIncremental: !processedPartialTail,
      context: serializeCodexContext(context),
    };
  }

  private addCodexRecord(
    row: unknown,
    filePath: string,
    meta: SourceMeta,
    result: AdapterImportResult,
    line: number,
    context: CodexFileContext,
    records: PendingCodexRecord[],
  ): void {
    const object = asObject(row);
    if (!object) {
      result.warnings.push(issue("warning", "record_not_object", "Usage record is not an object.", filePath, this.provider, line));
      return;
    }

    this.updateContext(object, context);
    const payload = asObject(object["payload"]);
    const isTokenCount = object["type"] === "event_msg" && payload?.["type"] === "token_count";
    // Codex persists response usage before its matching cumulative token_count.
    // Preserve the legacy prefix; after switching, count only response records.
    if (isTokenCount && context.responseIds) {
      return;
    }
    const usage = object["type"] === "token_usage_record"
      ? countsFromCodexUsage(asObject(payload?.["usage"]))
      : this.usageForRecord(object, payload, context);
    if (isTokenCount && !usage) {
      const info = payload?.["info"];
      if (info === null || info === undefined) {
        // Rate-limit-only heartbeats carry no token usage and are not import issues.
        return;
      }
      result.warnings.push(issue("warning", "missing_tokens", "Codex token_count event has info but no token usage payload.", filePath, this.provider, line));
      return;
    }
    if (!usage || (isTokenCount && context.copied !== undefined)) {
      return;
    }

    const tokens = tokensFromCodexCounts(usage);
    if (!hasNonZeroTokenUsage(tokens)) {
      return;
    }

    if (object["type"] === "token_usage_record") {
      // An empty set still selects response mode; id-less records stay separate.
      const seen = context.responseIds ??= new Set<string>();
      // `codex fork` copies the parent's records into the child rollout.
      // Skip them only after switching modes, so the copied token_count that follows is skipped too.
      const threadId = firstString(object, ["payload.thread_id"]);
      if (context.threadId && threadId && threadId !== context.threadId) {
        return;
      }
      const responseId = firstString(object, ["payload.response_id"]);
      if (responseId) {
        if (seen.has(responseId)) {
          return;
        }
        seen.add(responseId);
      }
    }

    records.push({
      provider: this.provider,
      model: firstString(object, modelContextPaths) ?? context.currentModel,
      sessionId: (object["type"] === "token_usage_record" ? firstString(object, ["payload.thread_id"]) : firstString(object, sessionIdPaths)) ?? context.sessionId,
      startedAt: normalizeIso(firstString(object, ["startedAt", "started_at", "timestamp", "createdAt", "created_at"])),
      endedAt: normalizeIso(firstString(object, ["endedAt", "ended_at", "completedAt", "completed_at"])),
      observedAt: normalizeIso(firstString(object, ["observedAt", "observed_at", "timestamp", "createdAt", "created_at"])) ?? meta.readAt,
      tokens,
      source: meta,
      raw: row,
    });
  }

  private usageForRecord(object: Record<string, unknown>, payload: Record<string, unknown> | undefined, context: CodexFileContext): CodexTokenCounts | undefined {
    if (object["type"] === "event_msg" && payload) {
      const totalUsage = countsFromCodexUsage(asObject(valueAt(payload, "info.total_token_usage")));
      const lastUsage = countsFromCodexUsage(asObject(valueAt(payload, "info.last_token_usage")));
      if (!totalUsage) {
        return lastUsage;
      }
      // Codex 0.151+ forks reference the parent's history instead of copying it, but may carry on its total.
      const delta = context.forked && !context.lastTotalUsage && lastUsage ? lastUsage : deltaCounts(totalUsage, context.lastTotalUsage);
      context.lastTotalUsage = totalUsage;
      return delta;
    }

    const genericUsage = asObject(object["usage"]) ?? asObject(valueAt(object, "message.usage")) ?? asObject(valueAt(object, "response.usage")) ?? asObject(valueAt(object, "payload.usage"));
    return countsFromCodexUsage(genericUsage);
  }

  private updateContext(object: Record<string, unknown>, context: CodexFileContext): void {
    const model = firstString(object, modelContextPaths);
    if (model) {
      context.currentModel = model;
      context.models.add(model);
    }
    if (object["type"] === "session_meta") {
      const metaThreadId = firstString(object, ["payload.id"]);
      const isParent = context.threadId !== undefined && metaThreadId !== undefined && metaThreadId !== context.threadId;
      if (isParent || (!context.threadId && firstString(object, ["payload.forked_from_id"]))) {
        context.forked = true;
        context.copied = Date.parse(firstString(object, ["timestamp"]) ?? "");
      }
      if (isParent) {
        return;
      }
      context.threadId ??= metaThreadId;
      if (context.forked && usageRecordVersionPattern.test(firstString(object, ["payload.cli_version"]) ?? "")) {
        // Its token_counts before the first record are copies, or the parent's total repeated after a failed request.
        context.responseIds ??= new Set();
      }
    } else if (context.forked) {
      const turnId = firstString(object, ["payload.turn_id"]);
      if (context.threadId && turnId && timeOrderedIdPattern.test(turnId) && timeOrderedIdPattern.test(context.threadId)) {
        // A turn older than this thread belongs to the parent.
        context.copied = turnId.slice(0, 13) < context.threadId.slice(0, 13) ? true : undefined;
      } else if (typeof context.copied === "number") {
        const at = Date.parse(firstString(object, ["timestamp"]) ?? "");
        context.copied = at - context.copied < copiedEventMaxGapMs ? at : undefined;
      }
    }
    // token_usage_record's payload.session_id is the root thread, which would fold subagent rollouts into it.
    const sessionId = object["type"] === "token_usage_record" ? undefined : firstString(object, sessionIdPaths);
    if (sessionId) {
      context.sessionId = sessionId;
    }
  }
}

// Rollout bulk lines (assistant output, tool transcripts) carry no usage or
// context fields and account for ~90% of file bytes. Lines whose top-level
// type marks them as bulk are skipped before JSON.parse unless they mention a
// field the parser would actually read (conservative substring guard).
const prefilterSkippableTypes = new Set(["compacted", "response_item"]);
const prefilterContextPattern = /"(model|usage|sessionId|session_id|conversationId|conversation_id|uuid)"\s*:/;

function isPrefilteredCodexLine(line: string): boolean {
  const typeIndex = line.indexOf('"type":"');
  if (typeIndex === -1 || typeIndex > 80) {
    return false;
  }
  const typeEnd = line.indexOf('"', typeIndex + 8);
  if (typeEnd === -1) {
    return false;
  }
  const type = line.slice(typeIndex + 8, typeEnd);
  if (!prefilterSkippableTypes.has(type)) {
    return false;
  }
  return !prefilterContextPattern.test(line);
}

function serializeCodexContext(context: CodexFileContext): CodexParseState["context"] {
  return {
    sessionId: context.sessionId,
    currentModel: context.currentModel,
    models: [...context.models].sort(),
    lastTotalUsage: context.lastTotalUsage ? { ...context.lastTotalUsage } : undefined,
    responseMode: context.responseIds ? true : undefined,
    threadId: context.threadId,
    forked: context.forked,
    copied: context.copied,
  };
}

function modelsUnchanged(prior: string[], current: Set<string>): boolean {
  if (prior.length !== current.size) {
    return false;
  }
  return prior.every((model) => current.has(model));
}

function validateCodexParseState(value: unknown): CodexParseState | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const candidate = value as Partial<CodexParseState>;
  const context = candidate.context;
  if (
    !Number.isSafeInteger(candidate.parsedBytes) ||
    (candidate.parsedBytes as number) < 0 ||
    typeof candidate.tailHash !== "string" ||
    !Number.isSafeInteger(candidate.lineCount) ||
    (candidate.lineCount as number) < 0 ||
    typeof candidate.allowIncremental !== "boolean" ||
    typeof context !== "object" ||
    context === null ||
    typeof context.sessionId !== "string" ||
    (context.currentModel !== undefined && typeof context.currentModel !== "string") ||
    !Array.isArray(context.models) ||
    context.models.some((model) => typeof model !== "string") ||
    (context.responseMode !== undefined && typeof context.responseMode !== "boolean") ||
    (context.forked !== undefined && typeof context.forked !== "boolean") ||
    (context.threadId !== undefined && typeof context.threadId !== "string") ||
    (context.copied !== undefined && context.copied !== true && !Number.isFinite(context.copied)) ||
    !validOptionalCounts(context.lastTotalUsage)
  ) {
    return undefined;
  }
  return candidate as CodexParseState;
}

function validOptionalCounts(value: unknown): boolean {
  if (value === undefined) {
    return true;
  }
  if (typeof value !== "object" || value === null) {
    return false;
  }
  return (["input", "cachedInput", "cacheWrite", "output"] as const).every((key) => {
    const count = (value as Record<string, unknown>)[key];
    return count === undefined || (typeof count === "number" && Number.isFinite(count));
  });
}

function parseJsonLine(
  line: string,
  filePath: string,
  lineNumber: number,
  result: AdapterImportResult,
  provider: UsageProvider,
): unknown | undefined {
  const trimmed = line.trim();
  try {
    return JSON.parse(trimmed) as unknown;
  } catch (error) {
    if (trimmed.startsWith("\\{")) {
      try {
        return JSON.parse(trimmed.slice(1)) as unknown;
      } catch {
        // Fall through to the original parse error for the actionable diagnostic.
      }
    }
    result.errors.push(issue("error", "malformed_jsonl", errorMessage(error), filePath, provider, lineNumber));
    return undefined;
  }
}

function countsFromCodexUsage(usage: Record<string, unknown> | undefined): CodexTokenCounts | undefined {
  if (!usage) {
    return undefined;
  }
  const rawInput = numberValue(usage["input_tokens"] ?? usage["inputTokens"] ?? usage["input"]);
  const cachedInput = numberValue(usage["cached_input_tokens"] ?? usage["cachedInputTokens"] ?? usage["cachedInput"] ?? usage["cached_input"]);
  const cacheWrite = numberValue(usage["cache_write_input_tokens"]);
  const output = numberValue(usage["output_tokens"] ?? usage["outputTokens"] ?? usage["output"]);
  if (rawInput === undefined && cachedInput === undefined && output === undefined) {
    return undefined;
  }
  return {
    input: rawInput,
    cachedInput,
    cacheWrite,
    output,
  };
}

function deltaCounts(current: CodexTokenCounts, previous: CodexTokenCounts | undefined): CodexTokenCounts {
  if (!previous) {
    return current;
  }
  return {
    input: deltaNumber(current.input, previous.input),
    cachedInput: deltaNumber(current.cachedInput, previous.cachedInput),
    cacheWrite: deltaNumber(current.cacheWrite, previous.cacheWrite),
    output: deltaNumber(current.output, previous.output),
  };
}

function deltaNumber(current: number | undefined, previous: number | undefined): number | undefined {
  if (current === undefined) {
    return undefined;
  }
  return Math.max(0, current - (previous ?? 0));
}

function tokensFromCodexCounts(counts: CodexTokenCounts): TokenBreakdown {
  const tokens: TokenBreakdown = {};
  if (counts.input !== undefined) {
    // Codex's input_tokens includes both cache reads and cache writes.
    tokens.input = Math.max(0, counts.input - (counts.cachedInput ?? 0) - (counts.cacheWrite ?? 0));
  }
  if (counts.cachedInput !== undefined) {
    tokens.cachedInput = counts.cachedInput;
  }
  // shortcut: Codex records one cache-write total with no TTL split, so all of it is booked as the default
  // 30m write (a 12h write bills 2.5x input, twice the 30m rate); split by TTL once rollouts record it.
  if (counts.cacheWrite) {
    tokens.cacheWrite30m = counts.cacheWrite;
  }
  if (counts.output !== undefined) {
    tokens.output = counts.output;
  }
  return tokens;
}

function hasNonZeroTokenUsage(tokens: TokenBreakdown): boolean {
  return Object.values(tokens).some((count) => typeof count === "number" && count > 0);
}

function sourceKind(filePath: string): SourceKind {
  const extension = path.extname(plainPath(filePath)).toLowerCase();
  if (extension === ".jsonl") {
    return "jsonl";
  }
  if (extension === ".json") {
    return "json";
  }
  return "unknown";
}

function sourceMeta(sourcePath: string, sourceKindValue: SourceKind, readAt: string): SourceMeta {
  return {
    sourcePath,
    sourceKind: sourceKindValue,
    schemaVersion: "local-usage-v2",
    parserVersion: jsonUsageParserVersion,
    readAt,
  };
}

function issue(
  severity: "warning" | "error",
  code: string,
  message: string,
  sourcePath?: string,
  provider?: UsageProvider,
  line?: number,
): ImportIssue {
  return { severity, code, message, sourcePath, provider, line };
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

function valueAt(object: Record<string, unknown>, pathValue: string): unknown {
  let current: unknown = object;
  for (const segment of pathValue.split(".")) {
    const currentObject = asObject(current);
    if (!currentObject) {
      return undefined;
    }
    current = currentObject[segment];
  }
  return current;
}

function firstString(object: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = key.includes(".") ? valueAt(object, key) : object[key];
    if (typeof value === "string" && value.trim()) {
      return value;
    }
  }
  return undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function normalizeIso(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return undefined;
  }
  return parsed.toISOString();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
