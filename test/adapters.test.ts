import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ClaudeUsageAdapter } from "../src/adapters/ClaudeUsageAdapter";
import { CodexUsageAdapter } from "../src/adapters/CodexUsageAdapter";

test("Claude adapter imports valid JSONL with source metadata", async () => {
  const result = await new ClaudeUsageAdapter("test/fixtures/claude/valid.jsonl").importUsage();

  assert.equal(result.provider, "claude");
  assert.equal(result.records.length, 2);
  assert.equal(result.errors.length, 0);
  assert.equal(result.records[0]?.provider, "claude");
  assert.equal(result.records[0]?.model, "claude-sonnet-4-6");
  assert.equal(result.records[0]?.tokens.input, 1200);
  assert.equal(result.sourceMeta[0]?.sourceKind, "jsonl");
  assert.ok(result.sourceMeta[0]?.parserVersion);
});

test("Codex adapter imports valid JSON array", async () => {
  const result = await new CodexUsageAdapter("test/fixtures/codex/valid.json").importUsage();

  assert.equal(result.provider, "codex");
  assert.equal(result.records.length, 2);
  assert.equal(result.records[0]?.tokens.cachedInput, 500);
});

test("adapter imports token-bearing partial records and skips model-only noise", async () => {
  const result = await new ClaudeUsageAdapter("test/fixtures/claude/partial.json").importUsage();

  assert.equal(result.records.length, 1);
  assert.equal(result.warnings.some((warning) => warning.code === "missing_model"), false);
  assert.equal(result.warnings.some((warning) => warning.code === "missing_tokens"), false);
});

test("malformed JSONL does not drop valid records", async () => {
  const result = await new ClaudeUsageAdapter("test/fixtures/claude/malformed.jsonl").importUsage();

  assert.equal(result.records.length, 1);
  assert.ok(result.errors.some((error) => error.code === "malformed_jsonl" && error.line === 2));
});

test("missing path becomes import error", async () => {
  const result = await new CodexUsageAdapter("test/fixtures/nope.json").importUsage();

  assert.equal(result.records.length, 0);
  assert.ok(result.errors.some((error) => error.code === "path_unreadable"));
});

test("empty directory reports actionable warning", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ai-code-usage-empty-"));
  try {
    const result = await new ClaudeUsageAdapter(dir).importUsage();
    assert.equal(result.records.length, 0);
    assert.ok(result.warnings.some((warning) => warning.code === "empty_directory"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("directory imports JSON and JSONL files only", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ai-code-usage-dir-"));
  try {
    await writeFile(path.join(dir, "usage.json"), JSON.stringify([{ model: "gpt-5.5", sessionId: "a", inputTokens: 1, startedAt: "2026-04-30" }]));
    await writeFile(path.join(dir, "notes.txt"), "ignored");
    const result = await new CodexUsageAdapter(dir).importUsage();
    assert.equal(result.records.length, 1);
    assert.equal(result.records[0]?.provider, "codex");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Claude adapter imports Claude Code transcript usage rows", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ai-code-usage-claude-transcript-"));
  try {
    await writeFile(
      path.join(dir, "session.jsonl"),
      [
        JSON.stringify({ type: "user", timestamp: "2026-04-30T08:00:00.000Z", sessionId: "fixture-claude-session" }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-04-30T08:01:00.000Z",
          sessionId: "fixture-claude-session",
          message: {
            model: "claude-sonnet-4-6",
            usage: {
              input_tokens: 1000,
              cache_creation_input_tokens: 200,
              cache_read_input_tokens: 50,
              output_tokens: 300,
            },
          },
        }),
      ].join("\n"),
    );

    const result = await new ClaudeUsageAdapter(dir).importUsage();

    assert.equal(result.records.length, 1);
    assert.equal(result.records[0]?.model, "claude-sonnet-4-6");
    assert.equal(result.records[0]?.tokens.input, 1000);
    assert.equal(result.records[0]?.tokens.cacheWrite5m, 200);
    assert.equal(result.records[0]?.tokens.cacheRead, 50);
    assert.equal(result.records[0]?.tokens.output, 300);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Claude adapter ignores the session cost total Claude Code appends", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ai-code-usage-claude-cost-state-"));
  try {
    await writeFile(
      path.join(dir, "session.jsonl"),
      [
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-04-30T08:01:00.000Z",
          sessionId: "fixture-claude-session",
          requestId: "req-1",
          message: { id: "msg-1", model: "claude-sonnet-4-6", usage: { input_tokens: 1000, output_tokens: 300 } },
        }),
        JSON.stringify({
          type: "cost-state",
          sessionId: "fixture-claude-session",
          totalCostUSD: 0.0075,
          modelUsage: { "claude-sonnet-4-6": { inputTokens: 1000, outputTokens: 300, costUSD: 0.0075 } },
        }),
      ].join("\n"),
    );

    const result = await new ClaudeUsageAdapter(dir).importUsage();

    assert.deepEqual(result.warnings, []);
    assert.equal(result.records.length, 1);
    assert.equal(result.records[0]?.cost, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Claude adapter skips zero-token synthetic transcript rows", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ai-code-usage-claude-synthetic-"));
  try {
    await writeFile(
      path.join(dir, "session.jsonl"),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-04-30T08:01:00.000Z",
        sessionId: "fixture-claude-session",
        message: {
          model: "<synthetic>",
          usage: {
            input_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            output_tokens: 0,
          },
        },
      }),
    );

    const result = await new ClaudeUsageAdapter(dir).importUsage();

    assert.equal(result.records.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Claude adapter splits nested cache creation durations", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ai-code-usage-claude-cache-"));
  try {
    await writeFile(
      path.join(dir, "session.jsonl"),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-04-30T08:01:00.000Z",
        sessionId: "fixture-claude-session",
        message: {
          model: "claude-sonnet-4-6",
          usage: {
            input_tokens: 10,
            cache_creation_input_tokens: 700,
            cache_read_input_tokens: 30,
            output_tokens: 20,
            cache_creation: {
              ephemeral_5m_input_tokens: 200,
              ephemeral_1h_input_tokens: 500,
            },
          },
        },
      }),
    );

    const result = await new ClaudeUsageAdapter(dir).importUsage();

    assert.equal(result.records.length, 1);
    assert.equal(result.records[0]?.tokens.cacheWrite5m, 200);
    assert.equal(result.records[0]?.tokens.cacheWrite1h, 500);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Claude adapter counts issue #10's split response once", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ai-code-usage-claude-issue10-"));
  // Verbatim from issue #10: thinking / text / tool_use lines of one API response.
  const usage = '"usage":{"input_tokens":2,"output_tokens":500,"cache_creation_input_tokens":1000,"cache_read_input_tokens":90000,"cache_creation":{"ephemeral_5m_input_tokens":0,"ephemeral_1h_input_tokens":1000}}';
  const lines = [
    `{"type":"assistant","sessionId":"s1","requestId":"req_A","timestamp":"2026-09-10T08:00:00.000Z","message":{"id":"msg_A","model":"claude-opus-5","role":"assistant","content":[{"type":"thinking","thinking":""}],${usage}}}`,
    `{"type":"assistant","sessionId":"s1","requestId":"req_A","timestamp":"2026-09-10T08:00:01.000Z","message":{"id":"msg_A","model":"claude-opus-5","role":"assistant","content":[{"type":"text","text":"Let me read the file."}],${usage}}}`,
    `{"type":"assistant","sessionId":"s1","requestId":"req_A","timestamp":"2026-09-10T08:00:02.000Z","message":{"id":"msg_A","model":"claude-opus-5","role":"assistant","content":[{"type":"tool_use","id":"toolu_1","name":"Read","input":{}}],${usage}}}`,
  ];
  try {
    const filePath = path.join(dir, "test.jsonl");
    await writeFile(filePath, lines.join("\n"));

    const result = await new ClaudeUsageAdapter().importUsageFile(filePath);

    assert.equal(result.records.length, 1);
    assert.equal(result.records[0]?.tokens.output, 500);
    assert.equal(result.records[0]?.tokens.cacheWrite1h, 1000);
    assert.equal(result.records[0]?.tokens.cacheRead, 90000);
    assert.equal(result.records[0]?.startedAt, "2026-09-10T08:00:00.000Z");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Claude adapter counts one assistant response once across duplicated transcript lines", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ai-code-usage-claude-dedupe-"));
  const assistant = (
    timestamp: string,
    usage: Record<string, number>,
    ids: { sessionId?: string; requestId?: string; messageId?: string },
  ): string =>
    JSON.stringify({
      type: "assistant",
      timestamp,
      sessionId: ids.sessionId ?? "session-a",
      requestId: ids.requestId,
      message: { id: ids.messageId, model: "claude-sonnet-4-6", usage },
    });
  // Claude repeats the whole response usage on every content-block line.
  const responseUsage = { input_tokens: 1000, cache_creation_input_tokens: 200, cache_read_input_tokens: 50, output_tokens: 300 };
  try {
    await writeFile(
      path.join(dir, "session.jsonl"),
      [
        JSON.stringify({ type: "user", timestamp: "2026-04-30T08:00:00.000Z", sessionId: "session-a" }),
        // thinking / text / tool_use lines of one response
        assistant("2026-04-30T08:01:00.000Z", responseUsage, { requestId: "req-1", messageId: "msg-1" }),
        assistant("2026-04-30T08:01:00.000Z", responseUsage, { requestId: "req-1", messageId: "msg-1" }),
        assistant("2026-04-30T08:01:00.000Z", responseUsage, { requestId: "req-1", messageId: "msg-1" }),
        // streaming snapshots of one response: only the final total counts
        assistant("2026-04-30T08:02:00.000Z", { input_tokens: 10, output_tokens: 5 }, { requestId: "req-2", messageId: "msg-2" }),
        assistant("2026-04-30T08:02:01.000Z", { input_tokens: 10, output_tokens: 90 }, { requestId: "req-2", messageId: "msg-2" }),
        // equal totals: the first record stays
        assistant("2026-04-30T08:03:00.000Z", { input_tokens: 5, output_tokens: 5 }, { requestId: "req-3", messageId: "msg-3" }),
        assistant("2026-04-30T08:04:00.000Z", { input_tokens: 10 }, { requestId: "req-3", messageId: "msg-3" }),
        // same message id, retried request
        assistant("2026-04-30T08:05:00.000Z", { input_tokens: 7, output_tokens: 3 }, { requestId: "req-retry", messageId: "msg-1" }),
        // no request id: never merged
        assistant("2026-04-30T08:06:00.000Z", { input_tokens: 1, output_tokens: 1 }, { messageId: "msg-4" }),
        // same ids copied into another session's transcript
        assistant("2026-04-30T08:07:00.000Z", { input_tokens: 2, output_tokens: 2 }, { sessionId: "session-b", requestId: "req-1", messageId: "msg-1" }),
      ].join("\n"),
    );
    // A copy in another file merges into the first file's record; the later file's own response stays.
    await writeFile(
      path.join(dir, "zz-session.jsonl"),
      [
        assistant("2026-04-30T08:08:00.000Z", { input_tokens: 11, output_tokens: 9 }, { sessionId: "session-c", requestId: "req-1", messageId: "msg-1" }),
        assistant("2026-04-30T08:08:00.000Z", { input_tokens: 11, output_tokens: 9 }, { sessionId: "session-c", requestId: "req-1", messageId: "msg-1" }),
        assistant("2026-04-30T08:09:00.000Z", { input_tokens: 12, output_tokens: 1 }, { sessionId: "session-c", requestId: "req-5", messageId: "msg-5" }),
      ].join("\n"),
    );

    const result = await new ClaudeUsageAdapter(dir).importUsage();

    assert.equal(result.records.length, 6);
    assert.deepEqual(result.records[0]?.tokens, { input: 1000, output: 300, cacheRead: 50, cacheWrite5m: 200 });
    assert.equal(result.records[0]?.sessionId, "session-a");
    assert.equal(result.records[1]?.tokens.input, 10);
    assert.equal(result.records[1]?.tokens.output, 90);
    assert.equal(result.records[2]?.startedAt, "2026-04-30T08:03:00.000Z");
    assert.equal(result.records[2]?.tokens.output, 5);
    assert.equal(result.records[3]?.tokens.input, 7);
    assert.equal(result.records[4]?.tokens.input, 1);
    assert.equal(result.records[5]?.sessionId, "session-c");
    assert.deepEqual(result.records[5]?.tokens, { input: 12, output: 1 });
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.warnings, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Claude adapter dedupes JSON exports and keeps non-transcript rows separate", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ai-code-usage-claude-dedupe-json-"));
  const usageRow = (timestamp: string, outputTokens: number): unknown => ({
    type: "assistant",
    timestamp,
    sessionId: "session-json",
    requestId: "req-9",
    message: { id: "msg-9", model: "claude-sonnet-4-6", usage: { input_tokens: 100, output_tokens: outputTokens } },
  });
  try {
    await writeFile(
      path.join(dir, "export.json"),
      JSON.stringify([
        // one response written twice: partial snapshot, then the final total
        usageRow("2026-04-30T09:00:00.000Z", 10),
        usageRow("2026-04-30T09:00:01.000Z", 40),
        // flat rows carry no response identity, so identical ones stay separate
        { model: "claude-sonnet-4-6", sessionId: "session-json", startedAt: "2026-04-30T09:01:00.000Z", inputTokens: 5, outputTokens: 1 },
        { model: "claude-sonnet-4-6", sessionId: "session-json", startedAt: "2026-04-30T09:01:00.000Z", inputTokens: 5, outputTokens: 1 },
        { type: "assistant", requestId: "req-generic", message: { id: "msg-generic", usage: {} }, tokens: { input: 3, output: 2 } },
        { type: "assistant", requestId: "req-generic", message: { id: "msg-generic", usage: {} }, tokens: { input: 3, output: 2 } },
      ]),
    );

    const result = await new ClaudeUsageAdapter(dir).importUsage();

    assert.equal(result.records.length, 5);
    assert.equal(result.records[0]?.tokens.output, 40);
    assert.equal(result.records[1]?.tokens.input, 5);
    assert.equal(result.records[2]?.tokens.input, 5);
    assert.equal(result.records[3]?.tokens.input, 3);
    assert.equal(result.records[4]?.tokens.input, 3);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.warnings, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Codex adapter imports nested session directories", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ai-code-usage-codex-sessions-"));
  try {
    const nested = path.join(dir, "2026", "05", "01");
    await mkdir(nested, { recursive: true });
    await writeFile(
      path.join(nested, "session.jsonl"),
      JSON.stringify({
        timestamp: "2026-05-01T02:00:00.000Z",
        session_id: "fixture-codex-session",
        response: {
          model: "gpt-5.5",
          usage: {
            input_tokens: 500,
            cached_input_tokens: 100,
            output_tokens: 80,
          },
        },
      }),
    );

    const result = await new CodexUsageAdapter(dir).importUsage();

    assert.equal(result.records.length, 1);
    assert.equal(result.records[0]?.sessionId, "fixture-codex-session");
    assert.equal(result.records[0]?.model, "gpt-5.5");
    assert.equal(result.records[0]?.tokens.cachedInput, 100);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Codex adapter imports last token usage and falls back to rollout filename session", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ai-code-usage-codex-rollout-"));
  try {
    const nested = path.join(dir, "2026", "05", "01");
    await mkdir(nested, { recursive: true });
    await writeFile(
      path.join(nested, "fixture-rollout-2026-05-01T00-00-00-abc123.jsonl"),
      [
        JSON.stringify({
          timestamp: "2026-05-01T00:00:00.000Z",
          type: "turn_context",
          payload: { model: "gpt-5.5" },
        }),
        JSON.stringify({
          timestamp: "2026-05-01T00:00:02.000Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              last_token_usage: {
                input_tokens: 42,
                cached_input_tokens: 7,
                output_tokens: 9,
              },
            },
          },
        }),
      ].join("\n"),
    );

    const result = await new CodexUsageAdapter(dir).importUsage();

    assert.equal(result.records.length, 1);
    assert.equal(result.records[0]?.sessionId, "fixture-rollout-2026-05-01T00-00-00-abc123");
    assert.equal(result.records[0]?.model, "gpt-5.5");
    assert.equal(result.records[0]?.tokens.input, 35);
    assert.equal(result.records[0]?.tokens.cachedInput, 7);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Codex adapter tolerates recoverable escaped rollout lines", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ai-code-usage-codex-escaped-line-"));
  try {
    await writeFile(
      path.join(dir, "rollout-escaped.jsonl"),
      [
        JSON.stringify({
          timestamp: "2026-05-01T00:00:00.000Z",
          type: "session_meta",
          payload: {
            id: "fixture-escaped-session",
          },
        }),
        `\\${JSON.stringify({
          timestamp: "2026-05-01T00:00:01.000Z",
          type: "event_msg",
          payload: {
            type: "task_started",
          },
        })}`,
        JSON.stringify({
          timestamp: "2026-05-01T00:00:02.000Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              last_token_usage: {
                input_tokens: 42,
                cached_input_tokens: 7,
                output_tokens: 9,
              },
            },
          },
        }),
      ].join("\n"),
    );

    const result = await new CodexUsageAdapter(dir).importUsage();

    assert.equal(result.records.length, 1);
    assert.equal(result.errors.some((error) => error.code === "malformed_jsonl"), false);
    assert.equal(result.records[0]?.sessionId, "fixture-escaped-session");
    assert.equal(result.records[0]?.tokens.input, 35);
    assert.equal(result.records[0]?.tokens.cachedInput, 7);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Codex adapter imports cumulative token counts as deltas", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ai-code-usage-codex-total-delta-"));
  try {
    await writeFile(
      path.join(dir, "rollout-total-delta.jsonl"),
      [
        JSON.stringify({
          timestamp: "2026-05-01T00:00:01.000Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              last_token_usage: {
                input_tokens: 100,
                cached_input_tokens: 40,
                output_tokens: 10,
              },
              total_token_usage: {
                input_tokens: 100,
                cached_input_tokens: 40,
                output_tokens: 10,
              },
            },
          },
        }),
        JSON.stringify({
          timestamp: "2026-05-01T00:00:02.000Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              last_token_usage: {
                input_tokens: 150,
                cached_input_tokens: 60,
                output_tokens: 15,
              },
              total_token_usage: {
                input_tokens: 150,
                cached_input_tokens: 60,
                output_tokens: 15,
              },
            },
          },
        }),
      ].join("\n"),
    );

    const result = await new CodexUsageAdapter(dir).importUsage();
    const totals = result.records.reduce(
      (sum, record) => ({
        input: sum.input + (record.tokens.input ?? 0),
        cachedInput: sum.cachedInput + (record.tokens.cachedInput ?? 0),
        output: sum.output + (record.tokens.output ?? 0),
      }),
      { input: 0, cachedInput: 0, output: 0 },
    );

    assert.equal(result.records.length, 2);
    assert.deepEqual(totals, { input: 90, cachedInput: 60, output: 15 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// UUIDv7 thread and turn ids: only the leading creation time matters.
const uuidAt = (time: string) => `${time}-7000-8000-${"0".repeat(12)}`;
const forkParentId = uuidAt("00000000-1000");
const forkChildId = uuidAt("00000000-4000");
const forkMeta = (timestamp: string, id: string, forkedFrom?: string) =>
  JSON.stringify({ timestamp, type: "session_meta", payload: { id, forked_from_id: forkedFrom } });
const forkTurn = (timestamp: string, turnId: string) => JSON.stringify({ timestamp, type: "event_msg", payload: { type: "task_started", turn_id: turnId } });
const forkTotal = (timestamp: string, total: number, last: number) =>
  JSON.stringify({
    timestamp,
    type: "event_msg",
    payload: { type: "token_count", info: { total_token_usage: { input_tokens: total, output_tokens: 0 }, last_token_usage: { input_tokens: last, output_tokens: 0 } } },
  });

test("Codex adapter skips token counts a fork copied from its parent", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ai-code-usage-codex-fork-copy-"));
  try {
    const copiedAt = "2026-05-01T00:00:10.000Z";
    const fileName = (id: string) => `rollout-2026-05-01T00-00-10-${id}.jsonl`;
    // Codex 0.100+: turn ids decide, however fast the fork's own turn follows the copy.
    await writeFile(
      path.join(dir, fileName(forkChildId)),
      [
        forkMeta(copiedAt, forkChildId, forkParentId),
        forkMeta(copiedAt, forkParentId),
        forkTurn(copiedAt, uuidAt("00000000-2000")),
        // A slow disk may stall the copy; the turn id still tells whose usage this is.
        forkTotal("2026-05-01T00:00:10.300Z", 100, 100),
        forkTurn("2026-05-01T00:00:10.300Z", uuidAt("00000000-3000")),
        forkTotal("2026-05-01T00:00:10.300Z", 300, 200),
        forkTurn("2026-05-01T00:00:10.305Z", uuidAt("00000000-5000")),
        forkTotal("2026-05-01T00:00:10.330Z", 330, 30),
        forkTotal("2026-05-01T00:00:12.000Z", 335, 5),
      ].join("\n"),
    );
    // Codex before 0.100: no turn ids and possibly no forked_from_id.
    const legacyId = uuidAt("00000000-6000");
    await writeFile(
      path.join(dir, fileName(legacyId)),
      [
        forkMeta(copiedAt, legacyId),
        forkMeta(copiedAt, forkParentId),
        forkTotal(copiedAt, 100, 100),
        forkTotal("2026-05-01T00:00:10.001Z", 300, 200),
        forkTotal("2026-05-01T00:00:15.000Z", 300, 200),
        forkTotal("2026-05-01T00:00:15.001Z", 340, 40),
      ].join("\n"),
    );

    // A subagent forked with only the parent's last turns: no parent session_meta, and the first turn's start is cut off.
    const subagentId = uuidAt("00000000-7000");
    await writeFile(
      path.join(dir, fileName(subagentId)),
      [
        forkMeta(copiedAt, subagentId, forkParentId),
        forkTotal(copiedAt, 300, 200),
        forkTurn(copiedAt, uuidAt("00000000-3000")),
        forkTurn(copiedAt, uuidAt("00000000-8000")),
        forkTotal("2026-05-01T00:00:11.000Z", 350, 50),
      ].join("\n"),
    );

    const adapter = new CodexUsageAdapter(dir);
    const result = await adapter.importUsage();
    const inputs = (sessionId: string) => result.records.filter((record) => record.sessionId === sessionId).map((record) => record.tokens.input);

    assert.deepEqual(inputs(forkChildId), [30, 5]);
    assert.deepEqual(inputs(legacyId), [40]);
    assert.deepEqual(inputs(subagentId), [50]);
    assert.equal(result.records.length, 4);

    // The panel can refresh while Codex is still writing the copy.
    for (const id of [forkChildId, legacyId, subagentId]) {
      const lines = (await readFile(path.join(dir, fileName(id)), "utf8")).split("\n");
      const growing = path.join(dir, `growing-${id}.jsonl`);
      const appended: number[] = [];
      let state: unknown;
      for (const line of lines) {
        await appendFile(growing, `${line}\n`);
        const step = await adapter.importUsageFileWithState(growing, state && JSON.parse(JSON.stringify(state)));
        appended.push(...step.result.records.map((record) => record.tokens.input ?? 0));
        state = step.state;
      }
      assert.deepEqual(appended, inputs(id));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Codex adapter ignores the parent's total repeated when a fork's first request fails", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ai-code-usage-codex-fork-limit-"));
  try {
    const record = (responseId: string, input: number) =>
      JSON.stringify({
        timestamp: "2026-05-01T00:00:20.000Z",
        type: "token_usage_record",
        payload: { response_id: responseId, thread_id: forkChildId, usage: { input_tokens: input, output_tokens: 0 } },
      });
    await writeFile(
      path.join(dir, "rollout.jsonl"),
      [
        forkMeta("2026-05-01T00:00:10.000Z", forkChildId, forkParentId),
        JSON.stringify({
          timestamp: "2026-05-01T00:00:15.000Z",
          type: "turn_context",
          payload: { turn_id: uuidAt("00000000-5000"), root_turn_id: uuidAt("00000000-5000"), model: "gpt-5.5" },
        }),
        forkTotal("2026-05-01T00:00:15.500Z", 300, 200),
        record("resp-child", 30),
        forkTotal("2026-05-01T00:00:20.000Z", 330, 30),
      ].join("\n"),
    );

    const result = await new CodexUsageAdapter(dir).importUsage();

    assert.deepEqual(result.records.map((entry) => entry.tokens.input), [30]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Codex adapter leaves the parent's total out of a fork that references its history", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ai-code-usage-codex-fork-reference-"));
  try {
    const filePath = path.join(dir, `rollout-2026-05-01T00-00-10-${forkChildId}.jsonl`);
    const adapter = new CodexUsageAdapter(dir);
    // The panel can cache a fresh fork before its first response arrives.
    await writeFile(filePath, `${forkMeta("2026-05-01T00:00:10.000Z", forkChildId, forkParentId)}\n`);
    const { state } = await adapter.importUsageFileWithState(filePath);
    await appendFile(filePath, `${forkTotal("2026-05-01T00:00:15.000Z", 330, 30)}\n${forkTotal("2026-05-01T00:00:20.000Z", 380, 50)}\n`);
    const appended = await adapter.importUsageFileWithState(filePath, JSON.parse(JSON.stringify(state)));

    assert.equal(appended.appended, true);
    assert.deepEqual(appended.result.records.map((record) => record.tokens.input), [30, 50]);
    assert.deepEqual((await adapter.importUsage()).records.map((record) => record.tokens.input), [30, 50]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Codex adapter splits cache writes out of input", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ai-code-usage-codex-cache-write-"));
  const usage = (input: number, cached: number, output: number, cacheWrite?: number) => ({
    input_tokens: input,
    cached_input_tokens: cached,
    ...(cacheWrite === undefined ? {} : { cache_write_input_tokens: cacheWrite }),
    output_tokens: output,
  });
  const totalLine = (second: number, total: object) =>
    JSON.stringify({ timestamp: `2026-05-01T00:00:0${second}.000Z`, type: "event_msg", payload: { type: "token_count", info: { total_token_usage: total } } });
  const responseLine = (second: number, responseId: string, response: object) =>
    JSON.stringify({ timestamp: `2026-05-01T00:00:0${second}.000Z`, type: "token_usage_record", payload: { response_id: responseId, usage: response } });
  try {
    await writeFile(path.join(dir, "rollout-responses.jsonl"), [responseLine(1, "resp-a", usage(100, 40, 10, 60)), responseLine(2, "resp-b", usage(50, 20, 5, 0))].join("\n"));
    await writeFile(path.join(dir, "rollout-totals.jsonl"), [totalLine(1, usage(100, 40, 10, 50)), totalLine(2, usage(250, 120, 25, 90))].join("\n"));
    // Codex upgraded mid-file: the field first appears in a later cumulative total.
    await writeFile(path.join(dir, "rollout-upgrade.jsonl"), [totalLine(1, usage(100, 40, 10)), totalLine(2, usage(200, 90, 20, 30))].join("\n"));

    const result = await new CodexUsageAdapter(dir).importUsage();
    const tokensOf = (sessionId: string) => result.records.filter((record) => record.sessionId === sessionId).map((record) => record.tokens);

    assert.deepEqual(result.errors, []);
    assert.deepEqual(tokensOf("rollout-responses"), [
      { input: 0, cachedInput: 40, cacheWrite30m: 60, output: 10 },
      { input: 30, cachedInput: 20, output: 5 },
    ]);
    assert.deepEqual(tokensOf("rollout-totals"), [
      { input: 10, cachedInput: 40, cacheWrite30m: 50, output: 10 },
      { input: 30, cachedInput: 80, cacheWrite30m: 40, output: 15 },
    ]);
    assert.deepEqual(tokensOf("rollout-upgrade"), [
      { input: 60, cachedInput: 40, output: 10 },
      { input: 20, cachedInput: 50, cacheWrite30m: 30, output: 10 },
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Codex adapter backfills token usage model from a later single-model turn context", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ai-code-usage-codex-model-backfill-"));
  try {
    await writeFile(
      path.join(dir, "rollout-single-model.jsonl"),
      [
        JSON.stringify({
          timestamp: "2026-05-01T00:00:01.000Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              last_token_usage: {
                input_tokens: 100,
                cached_input_tokens: 80,
                output_tokens: 12,
              },
            },
          },
        }),
        JSON.stringify({
          timestamp: "2026-05-01T00:00:02.000Z",
          type: "turn_context",
          payload: {
            model: "gpt-5.5",
          },
        }),
      ].join("\n"),
    );

    const result = await new CodexUsageAdapter(dir).importUsage();

    assert.equal(result.records.length, 1);
    assert.equal(result.records[0]?.model, "gpt-5.5");
    assert.equal(result.records[0]?.tokens.input, 20);
    assert.equal(result.records[0]?.tokens.cachedInput, 80);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Codex adapter keeps early model-less token usage unknown when a file has multiple models", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ai-code-usage-codex-ambiguous-model-"));
  try {
    await writeFile(
      path.join(dir, "rollout-multiple-models.jsonl"),
      [
        JSON.stringify({
          timestamp: "2026-05-01T00:00:01.000Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              last_token_usage: {
                input_tokens: 100,
                output_tokens: 12,
              },
            },
          },
        }),
        JSON.stringify({
          timestamp: "2026-05-01T00:00:02.000Z",
          type: "turn_context",
          payload: {
            model: "gpt-5.5",
          },
        }),
        JSON.stringify({
          timestamp: "2026-05-01T00:00:03.000Z",
          type: "turn_context",
          payload: {
            model: "gpt-5.4-mini",
          },
        }),
      ].join("\n"),
    );

    const result = await new CodexUsageAdapter(dir).importUsage();

    assert.equal(result.records.length, 1);
    assert.equal(result.records[0]?.model, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Codex adapter silently skips rate-limit-only token_count events with null info", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ai-code-usage-codex-rate-limit-only-"));
  try {
    await writeFile(
      path.join(dir, "rollout-rate-limit-only.jsonl"),
      JSON.stringify({
        timestamp: "2026-05-01T00:00:01.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: null,
          rate_limits: {
            primary: { used_percent: 12.5, window_minutes: 300, resets_in_seconds: 1800 },
            secondary: { used_percent: 3.2, window_minutes: 10080, resets_in_seconds: 86400 },
          },
        },
      }),
    );

    const result = await new CodexUsageAdapter(dir).importUsage();

    assert.equal(result.records.length, 0);
    assert.equal(result.warnings.length, 0);
    assert.equal(result.errors.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Codex adapter still warns when token_count info lacks usage fields", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ai-code-usage-codex-info-no-usage-"));
  try {
    await writeFile(
      path.join(dir, "rollout-info-no-usage.jsonl"),
      JSON.stringify({
        timestamp: "2026-05-01T00:00:01.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            model_context_window: 272000,
          },
        },
      }),
    );

    const result = await new CodexUsageAdapter(dir).importUsage();

    assert.equal(result.records.length, 0);
    assert.ok(result.warnings.some((warning) => warning.code === "missing_tokens" && warning.line === 1));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
