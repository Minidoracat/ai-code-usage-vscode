import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import zlib from "node:zlib";
import { ClaudeUsageAdapter } from "../src/adapters/ClaudeUsageAdapter";
import { CodexUsageAdapter } from "../src/adapters/CodexUsageAdapter";
import { zstdContentSize } from "../src/adapters/jsonlStream";
import { CachedUsageImporter } from "../src/services/CachedUsageImporter";
import { SourceDetectionService } from "../src/services/SourceDetectionService";
import { TimeRangeService } from "../src/services/TimeRangeService";
import { resolveTimeZone } from "../src/services/TimeZoneService";

/** Records which files were parsed and whether each parse resumed from a prior state. */
class SpyCodexAdapter extends CodexUsageAdapter {
  public outcomes: Array<{ file: string; appended?: boolean }> = [];

  public override async importUsageFileWithState(filePath: string, prior?: unknown, readAt?: string) {
    const outcome = await super.importUsageFileWithState(filePath, prior, readAt);
    this.outcomes.push({ file: path.basename(filePath), appended: outcome.appended });
    return outcome;
  }
}

const tokenCount = (timestamp: string, input: number, output: number) =>
  JSON.stringify({ timestamp, type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: output } } } });
const turnContext = (timestamp: string, model: string) => JSON.stringify({ timestamp, type: "turn_context", payload: { model } });
const body = [turnContext("2026-05-01T00:00:00.000Z", "gpt-test"), tokenCount("2026-05-01T00:01:00.000Z", 100, 10), tokenCount("2026-05-01T00:02:00.000Z", 250, 30)].join("\n") + "\n";
const inputTotal = (records: Array<{ tokens: { input?: number } }>) => records.reduce((total, record) => total + (record.tokens.input ?? 0), 0);
const range = (start: string, end: string) =>
  new TimeRangeService(() => new Date(`${end}T12:00:00.000Z`), resolveTimeZone("utc")).resolve("custom", { start, end });
const source = (root: string, adapter: CodexUsageAdapter) => ({ provider: "codex" as const, sourcePath: root, adapter });

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "codex-zstd-"));
  const sourceRoot = path.join(root, "source");
  await mkdir(sourceRoot, { recursive: true });
  return { root, sourceRoot, cacheRoot: path.join(root, "cache"), dispose: () => rm(root, { recursive: true, force: true }) };
}

/** utimes() takes millisecond Dates; settle each write on one so both forms can carry the identical mtime, as Codex's exact copy does. */
async function write(file: string, content: string, flag: "w" | "a" = "w") {
  await writeFile(file, content, { flag });
  const rounded = (await stat(file)).mtime;
  await utimes(file, rounded, rounded);
}

/** Mimics Codex: publish the .zst with the plain file's mtime, then remove the plain file. */
async function compress(plain: string, keepPlain = false) {
  const plainStat = await stat(plain);
  await writeFile(`${plain}.zst`, zlib.zstdCompressSync(await readFile(plain)));
  await utimes(`${plain}.zst`, plainStat.atime, plainStat.mtime);
  if (!keepPlain) {
    await rm(plain);
  }
}

/** Mimics Codex resuming a compressed rollout: restore the plain file with the same mtime, then remove the .zst. */
async function restore(plain: string) {
  const zstStat = await stat(`${plain}.zst`);
  await writeFile(plain, zlib.zstdDecompressSync(await readFile(`${plain}.zst`)));
  await utimes(plain, zstStat.atime, zstStat.mtime);
  await rm(`${plain}.zst`);
}

test("a compressed Codex rollout parses to the same records as the plain file", async () => {
  const f = await fixture();
  try {
    const plain = path.join(f.sourceRoot, "rollout-2026-05-01T00-00-00-fixture-a.jsonl");
    await write(plain, body);
    const fromPlain = await new CodexUsageAdapter(f.sourceRoot).importUsage();
    await compress(plain);
    const fromZst = await new CodexUsageAdapter(f.sourceRoot).importUsage();
    const comparable = (result: typeof fromPlain) => result.records.map(({ source: _source, raw: _raw, ...rest }) => rest);

    assert.deepEqual(comparable(fromZst), comparable(fromPlain));
    assert.equal(fromZst.records.length, 2);
    assert.equal(fromZst.records[0]?.sessionId, "rollout-2026-05-01T00-00-00-fixture-a");
    assert.deepEqual(fromZst.errors, []);
  } finally {
    await f.dispose();
  }
});

test("a rollout present as both .jsonl and .jsonl.zst counts once and survives the plain file's removal", async () => {
  const f = await fixture();
  try {
    const plain = path.join(f.sourceRoot, "rollout-2026-05-01T00-00-00-fixture-b.jsonl");
    await write(plain, body);
    await compress(plain, true);
    const spy = new SpyCodexAdapter(f.sourceRoot);
    const importer = new CachedUsageImporter(f.cacheRoot);
    const first = await importer.loadForRange({ sources: [source(f.sourceRoot, spy)], range: range("2026-05-01", "2026-05-01") });

    assert.equal(first.imports[0]?.records.length, 2);
    assert.equal(inputTotal(first.imports[0]!.records), 250);
    assert.deepEqual(spy.outcomes.map((outcome) => outcome.file), ["rollout-2026-05-01T00-00-00-fixture-b.jsonl"]);

    await rm(plain);
    const second = await importer.loadForRange({ sources: [source(f.sourceRoot, spy)], range: range("2026-05-01", "2026-05-01") });
    assert.equal(inputTotal(second.imports[0]!.records), 250);
    assert.equal(spy.outcomes.length, 1, "the compressed twin reuses the plain file's cache entry");
    assert.equal(second.cache.status, "warm");
  } finally {
    await f.dispose();
  }
});

test("compressing a cached rollout keeps its cache entry, and a restored rollout resumes appended lines", async () => {
  const f = await fixture();
  try {
    const plain = path.join(f.sourceRoot, "rollout-2026-05-01T00-00-00-fixture-c.jsonl");
    await write(plain, body);
    const old = new Date("2026-05-01T00:03:00.000Z");
    await utimes(plain, old, old);
    const spy = new SpyCodexAdapter(f.sourceRoot);
    const window = range("2026-05-01", "2026-05-20");
    const importer = new CachedUsageImporter(f.cacheRoot);
    assert.equal(inputTotal((await importer.loadForRange({ sources: [source(f.sourceRoot, spy)], range: window })).imports[0]!.records), 250);

    await compress(plain);
    const compressed = await importer.loadForRange({ sources: [source(f.sourceRoot, spy)], range: window });
    assert.equal(inputTotal(compressed.imports[0]!.records), 250);
    assert.equal(spy.outcomes.length, 1, "compressed twin must not be reparsed");
    assert.equal(compressed.cache.historicalComplete, true);

    const restarted = new CachedUsageImporter(f.cacheRoot);
    assert.equal(inputTotal((await restarted.loadForRange({ sources: [source(f.sourceRoot, spy)], range: window })).imports[0]!.records), 250);
    assert.equal(spy.outcomes.length, 1);

    await restore(plain);
    assert.equal(inputTotal((await restarted.loadForRange({ sources: [source(f.sourceRoot, spy)], range: window })).imports[0]!.records), 250);
    assert.equal(spy.outcomes.length, 1, "restoring without new lines does not reparse");

    await write(plain, tokenCount("2026-05-10T00:00:00.000Z", 400, 40) + "\n", "a");
    const appended = await restarted.loadForRange({ sources: [source(f.sourceRoot, spy)], range: window });
    assert.equal(appended.imports[0]?.records.length, 3);
    assert.equal(inputTotal(appended.imports[0]!.records), 400);
    assert.equal(spy.outcomes.at(-1)?.appended, true);
  } finally {
    await f.dispose();
  }
});

test("a rollout first seen compressed resumes from the decoded offset once restored and appended", async () => {
  const f = await fixture();
  try {
    const plain = path.join(f.sourceRoot, "rollout-2026-05-01T00-00-00-fixture-d.jsonl");
    await write(plain, body);
    await compress(plain);
    const spy = new SpyCodexAdapter(f.sourceRoot);
    const window = range("2026-05-01", "2026-05-20");
    const importer = new CachedUsageImporter(f.cacheRoot);
    assert.equal(inputTotal((await importer.loadForRange({ sources: [source(f.sourceRoot, spy)], range: window })).imports[0]!.records), 250);

    await restore(plain);
    await write(plain, tokenCount("2026-05-10T00:00:00.000Z", 400, 40) + "\n", "a");
    const appended = await importer.loadForRange({ sources: [source(f.sourceRoot, spy)], range: window });
    assert.equal(appended.imports[0]?.records.length, 3);
    assert.equal(inputTotal(appended.imports[0]!.records), 400);
    assert.deepEqual(spy.outcomes.map((outcome) => outcome.appended), [undefined, true]);

    await compress(plain);
    const recompressed = await importer.loadForRange({ sources: [source(f.sourceRoot, spy)], range: window });
    assert.equal(recompressed.imports[0]?.records.length, 3);
    assert.equal(inputTotal(recompressed.imports[0]!.records), 400);
    assert.equal(spy.outcomes.length, 2, "same mtime as the appended plain file: no reparse");
  } finally {
    await f.dispose();
  }
});

test("without zstd support, cached history stays and uncached compressed rollouts are reported until support returns", async (t) => {
  const f = await fixture();
  try {
    const cachedPlain = path.join(f.sourceRoot, "rollout-2026-05-01T00-00-00-fixture-e.jsonl");
    const neverSeen = path.join(f.sourceRoot, "rollout-2026-05-02T00-00-00-fixture-f.jsonl");
    await write(cachedPlain, body);
    const window = range("2026-05-01", "2026-05-20");
    const adapter = new CodexUsageAdapter(f.sourceRoot);
    const importer = new CachedUsageImporter(f.cacheRoot);
    assert.equal(inputTotal((await importer.loadForRange({ sources: [source(f.sourceRoot, adapter)], range: window })).imports[0]!.records), 250);

    await compress(cachedPlain);
    await write(neverSeen, [turnContext("2026-05-02T00:00:00.000Z", "gpt-test"), tokenCount("2026-05-02T00:01:00.000Z", 70, 7)].join("\n") + "\n");
    await compress(neverSeen);
    // Redefined, not assigned: the export is read-only. t.mock.property is missing on Node 22.15, the oldest runtime this must work on.
    const supported = Object.getOwnPropertyDescriptor(zlib, "createZstdDecompress")!;
    t.after(() => Object.defineProperty(zlib, "createZstdDecompress", supported));
    Object.defineProperty(zlib, "createZstdDecompress", { ...supported, value: undefined });
    const blind = await importer.loadForRange({ sources: [source(f.sourceRoot, adapter)], range: window });
    assert.equal(inputTotal(blind.imports[0]!.records), 250);
    assert.deepEqual(blind.imports[0]!.errors.map((error) => error.code), ["file_unreadable"]);
    assert.match(blind.imports[0]!.errors[0]!.message, /zstd/);

    Object.defineProperty(zlib, "createZstdDecompress", supported);
    const healed = await importer.loadForRange({ sources: [source(f.sourceRoot, adapter)], range: window });
    assert.equal(inputTotal(healed.imports[0]!.records), 320);
    assert.deepEqual(healed.imports[0]!.errors, []);
  } finally {
    await f.dispose();
  }
});

test("a corrupt .jsonl.zst is reported as unreadable and keeps cached records", async () => {
  const f = await fixture();
  try {
    const plain = path.join(f.sourceRoot, "rollout-2026-05-01T00-00-00-fixture-g.jsonl");
    await write(plain, body);
    const window = range("2026-05-01", "2026-05-20");
    const adapter = new CodexUsageAdapter(f.sourceRoot);
    const importer = new CachedUsageImporter(f.cacheRoot);
    await importer.loadForRange({ sources: [source(f.sourceRoot, adapter)], range: window });

    await rm(plain);
    await writeFile(`${plain}.zst`, zlib.zstdCompressSync(Buffer.from(body)).subarray(0, 20)); // truncated, new mtime
    const truncated = await importer.loadForRange({ sources: [source(f.sourceRoot, adapter)], range: window });
    assert.equal(inputTotal(truncated.imports[0]!.records), 250);
    assert.deepEqual(truncated.imports[0]!.errors.map((error) => error.code), ["file_unreadable"]);

    await writeFile(path.join(f.sourceRoot, "rollout-2026-05-03T00-00-00-fixture-h.jsonl.zst"), "not zstd");
    const garbage = await importer.loadForRange({ sources: [source(f.sourceRoot, adapter)], range: window });
    assert.equal(inputTotal(garbage.imports[0]!.records), 250);
    assert.deepEqual(garbage.imports[0]!.errors.map((error) => error.code), ["file_unreadable", "file_unreadable"]);
  } finally {
    await f.dispose();
  }
});

test("the zstd header's declared size is read for every field width", () => {
  // Node before 24.20 ends a truncated file without an error, so the reader compares against this size; CI runs a Node that errors first.
  for (const size of [0, 3, 800, 160_000]) {
    assert.equal(zstdContentSize(zlib.zstdCompressSync(Buffer.alloc(size, "a"))), size, `${size} bytes`);
  }
  assert.equal(zstdContentSize(Buffer.from("not zstd")), undefined);
  // A file cut inside the header must still count as truncated, not as "no size declared".
  const frame = zlib.zstdCompressSync(Buffer.alloc(160_000, "a"));
  for (const length of [1, 3, 5, 6]) {
    assert.equal(zstdContentSize(frame.subarray(0, length)), Number.POSITIVE_INFINITY, `${length}-byte header`);
  }
});

test("detection finds a fully compressed Codex tree, and other providers still ignore .zst", async () => {
  const f = await fixture();
  try {
    const codexDir = path.join(f.root, ".codex", "sessions", "2026", "05", "01");
    const claudeDir = path.join(f.root, ".claude", "projects", "p");
    await mkdir(codexDir, { recursive: true });
    await mkdir(claudeDir, { recursive: true });
    await writeFile(path.join(codexDir, "rollout-2026-05-01T00-00-00-fixture-i.jsonl.zst"), zlib.zstdCompressSync(Buffer.from(body)));
    await writeFile(path.join(claudeDir, "s.jsonl.zst"), zlib.zstdCompressSync(Buffer.from(body)));

    const detected = await new SourceDetectionService(f.root, {}, process.platform).detect();
    assert.deepEqual(detected.map((entry) => [entry.provider, entry.files]), [["codex", 1]]);
    assert.equal((await new ClaudeUsageAdapter(claudeDir).listUsageFiles()).files.length, 0);
  } finally {
    await f.dispose();
  }
});
