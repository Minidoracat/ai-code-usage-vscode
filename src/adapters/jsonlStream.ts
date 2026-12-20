import { createHash } from "node:crypto";
import { createReadStream, promises as fs } from "node:fs";
import { pipeline } from "node:stream";
import zlib from "node:zlib";

export const tailWindowBytes = 4_096;

/** Codex compresses cold rollouts to `<name>.jsonl.zst`: same bytes once decoded, same mtime as the plain file. */
export function isZstdPath(filePath: string): boolean {
  return /\.zst$/i.test(filePath);
}

/** The plain path a compressed file stands in for; other paths are returned unchanged. */
export function plainPath(filePath: string): string {
  return filePath.replace(/\.zst$/i, "");
}

export type JsonlStreamResult = {
  /** Byte offset just past the last complete (newline-terminated) line. */
  parsedBytes: number;
  /** Number of newline-terminated lines consumed. */
  lineCount: number;
  /** Whether any non-whitespace content was seen, including a partial tail. */
  sawContent: boolean;
  /** Unterminated trailing bytes after the last newline, if any. */
  partialTail?: string;
  /** sha256 of the last min(4096, consumed) bytes ending at parsedBytes. */
  tailHash: string;
};

/**
 * Streams a JSONL file line by line with byte-accurate offsets. Lines are
 * split on \n at the byte level (safe for UTF-8) and stripped of trailing \r.
 * The unterminated tail, if present, is returned instead of being emitted so
 * callers can decide whether to process it (full parse parity) or wait for the
 * writer to finish the line (incremental parse).
 *
 * A `.zst` file is decompressed while it is read; offsets and the tail hash
 * then refer to the decoded bytes, which equal the plain file Codex restores,
 * so a restored rollout can resume from them. `start` is not supported there.
 */
export async function streamJsonlLines(
  filePath: string,
  onLine: (line: string, lineNumber: number) => void,
  options: { start?: number; lineNumberBase?: number } = {},
): Promise<JsonlStreamResult> {
  const start = options.start ?? 0;
  let lineNumber = options.lineNumberBase ?? 0;
  let parsedBytes = start;
  let sawContent = false;
  let pending: Buffer = Buffer.alloc(0);
  // Seed the rolling window with the bytes preceding `start` so a short
  // appended segment still hashes the full window ending at parsedBytes.
  let tailWindow: Buffer = start > 0 ? await readWindowBefore(filePath, start) : Buffer.alloc(0);

  const appendTailWindow = (consumed: Buffer): void => {
    tailWindow = Buffer.concat([tailWindow, consumed]);
    if (tailWindow.length > tailWindowBytes) {
      tailWindow = tailWindow.subarray(tailWindow.length - tailWindowBytes);
    }
  };

  const decompress = isZstdPath(filePath) ? zstdDecompressor() : undefined;
  const file = createReadStream(filePath, start > 0 ? { start } : {});
  // pipeline forwards a failed open or a corrupt frame to the iterator below.
  const stream = decompress ? pipeline(file, decompress, () => undefined) : file;
  // Node before 24.20 (VS Code before 1.139) ends a truncated or empty zstd file without an error, so check the declared size here.
  let declaredBytes: number | undefined;
  if (decompress) {
    declaredBytes = Number.POSITIVE_INFINITY; // nothing read yet: an empty file is truncated too
    file.once("data", (header) => (declaredBytes = zstdContentSize(header as Buffer)));
  }
  let decodedBytes = 0;
  for await (const chunk of stream) {
    decodedBytes += (chunk as Buffer).length;
    pending = pending.length === 0 ? (chunk as Buffer) : Buffer.concat([pending, chunk as Buffer]);
    let lineStart = 0;
    let newlineIndex = pending.indexOf(10, lineStart);
    while (newlineIndex !== -1) {
      const lineBytes = pending.subarray(lineStart, newlineIndex);
      const line = decodeLine(lineBytes);
      lineNumber += 1;
      if (line.trim()) {
        sawContent = true;
      }
      onLine(line, lineNumber);
      lineStart = newlineIndex + 1;
      newlineIndex = pending.indexOf(10, lineStart);
    }
    if (lineStart > 0) {
      appendTailWindow(pending.subarray(0, lineStart));
      parsedBytes += lineStart;
      pending = Buffer.from(pending.subarray(lineStart));
    }
  }
  if (declaredBytes !== undefined && decodedBytes < declaredBytes) {
    throw new Error("Compressed session file is truncated.");
  }

  let partialTail: string | undefined;
  if (pending.length > 0) {
    const tailText = decodeLine(pending);
    if (tailText.trim()) {
      sawContent = true;
      partialTail = tailText;
    }
  }

  return {
    parsedBytes,
    lineCount: lineNumber - (options.lineNumberBase ?? 0),
    sawContent,
    partialTail,
    tailHash: sha256Hex(tailWindow),
  };
}

/** Verifies that the bytes leading up to parsedBytes still match tailHash. */
export async function tailMatches(filePath: string, parsedBytes: number, tailHash: string): Promise<boolean> {
  const windowSize = Math.min(tailWindowBytes, parsedBytes);
  if (windowSize <= 0) {
    return parsedBytes === 0;
  }
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(filePath, "r");
    const buffer = Buffer.alloc(windowSize);
    const { bytesRead } = await handle.read(buffer, 0, windowSize, parsedBytes - windowSize);
    if (bytesRead !== windowSize) {
      return false;
    }
    return sha256Hex(buffer) === tailHash;
  } catch {
    return false;
  } finally {
    await handle?.close();
  }
}

/**
 * Decoded size the first zstd frame declares in its header (Codex always declares one).
 * Infinity when the header itself is cut off; undefined when no size is declared or the bytes are not zstd, which the decoder rejects.
 */
export function zstdContentSize(header: Buffer): number | undefined {
  if (header.length >= 4 && header.readUInt32LE(0) !== 0xfd2fb528) {
    return undefined;
  }
  if (header.length < 6) {
    return Number.POSITIVE_INFINITY; // shorter than the smallest frame header
  }
  const descriptor = header[4] ?? 0;
  const singleSegment = (descriptor >> 5) & 1;
  const fieldBytes = [singleSegment, 2, 4, 8][descriptor >> 6] ?? 0;
  const offset = 5 + (singleSegment ? 0 : 1) + ([0, 1, 2, 4][descriptor & 3] ?? 0);
  if (fieldBytes === 0) {
    return undefined;
  }
  if (header.length < offset + fieldBytes) {
    return Number.POSITIVE_INFINITY;
  }
  if (fieldBytes === 1) {
    return header[offset];
  }
  if (fieldBytes === 2) {
    return header.readUInt16LE(offset) + 256; // the 2-byte field is stored minus 256
  }
  return fieldBytes === 4 ? header.readUInt32LE(offset) : Number(header.readBigUInt64LE(offset));
}

function zstdDecompressor(): zlib.ZstdDecompress {
  // Node gained zstd in 22.15; VS Code ships it from 1.101.
  if (typeof zlib.createZstdDecompress !== "function") {
    throw new Error("Reading zstd-compressed sessions needs VS Code 1.101 or later; this editor's runtime has no zstd support.");
  }
  // 64 KiB chunks: the line splitter above re-copies its pending buffer per chunk, so the 16 KiB default is ~4x slower on long lines.
  return zlib.createZstdDecompress({ chunkSize: 64 * 1024 });
}

async function readWindowBefore(filePath: string, end: number): Promise<Buffer> {
  const windowSize = Math.min(tailWindowBytes, end);
  if (windowSize <= 0) {
    return Buffer.alloc(0);
  }
  const handle = await fs.open(filePath, "r");
  try {
    const buffer = Buffer.alloc(windowSize);
    const { bytesRead } = await handle.read(buffer, 0, windowSize, end - windowSize);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

function decodeLine(bytes: Buffer): string {
  const trimmed = bytes.length > 0 && bytes[bytes.length - 1] === 13 ? bytes.subarray(0, bytes.length - 1) : bytes;
  return trimmed.toString("utf8");
}

function sha256Hex(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}
