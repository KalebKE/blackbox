import fs from "node:fs";
import type Database from "better-sqlite3";
import { deleteOffset, getOffset, offsetsWithPrefix, putOffset } from "../store";

/** Shared helpers for offset-tracked, append-only file scanning. */

export const nowIso = (): string => new Date().toISOString();

/**
 * Record adapter freshness at most once a minute. Throttling avoids repeated
 * database writes during quiet scan cycles with no new events.
 */
const STAMP_MIN_INTERVAL_MS = 60_000;

export function stampScan(db: Database.Database, source: string): void {
  const prev = getOffset(db, source, "last_scan_at");
  if (prev !== null) {
    const age = Date.now() - Date.parse(prev);
    if (Number.isFinite(age) && age >= 0 && age < STAMP_MIN_INTERVAL_MS) return;
  }
  putOffset(db, source, "last_scan_at", nowIso());
}

export function savedOffset(db: Database.Database, source: string, path: string): number {
  const v = getOffset(db, source, path);
  const n = v == null ? 0 : parseInt(v, 10);
  return Number.isNaN(n) ? 0 : n;
}

/** Bytes read per step. Memory per file stays at this plus the longest line. */
export const READ_CHUNK_BYTES = 8 * 1024 * 1024;

/**
 * A file a collector could not read: it would not open, a read failed, or one
 * line was longer than V8's longest string. Raised only from inside the
 * readers below, so a caller can tell a read failure from its own errors.
 */
export class FileReadError extends Error {
  constructor(
    readonly file: string,
    readonly cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "FileReadError";
  }

  /** The file is gone (deleted between listing and reading): nothing to count. */
  get missing(): boolean {
    return (this.cause as { code?: unknown } | null)?.code === "ENOENT";
  }
}

function guard<T>(file: string, step: () => T): T {
  try {
    return step();
  } catch (e) {
    throw e instanceof FileReadError ? e : new FileReadError(file, e);
  }
}

/** A file's size; FileReadError when it cannot be stat'ed. */
export function fileSize(file: string): number {
  return guard(file, () => fs.statSync(file).size);
}

export interface FileLine {
  /** The line, without its newline. */
  text: string;
  /** Byte offset of the line's first byte. */
  start: number;
  /** Byte offset just past the line's newline (or past the line, for a tail). */
  end: number;
}

/**
 * Stream the lines in bytes [offset, end) of a file, a bounded chunk at a
 * time — never the whole file in one Buffer or string, so file size does not
 * matter. Lines split on the newline BYTE, which never occurs inside a
 * multi-byte UTF-8 sequence, so a chunk boundary cannot corrupt text.
 *
 * Only newline-terminated lines are yielded by default: a trailing partial is
 * a record still being appended and is left for the next scan. `tail: true`
 * also yields it, for parsers that re-read a whole file each pass.
 *
 * Every failure is a FileReadError.
 */
export function* fileLines(
  file: string,
  offset: number,
  end: number,
  opts: { chunkBytes?: number; tail?: boolean } = {},
): Generator<FileLine> {
  const chunkBytes = opts.chunkBytes ?? READ_CHUNK_BYTES;
  if (!Number.isInteger(chunkBytes) || chunkBytes < 1) throw new Error("chunkBytes must be positive");
  if (offset >= end) return;
  const fd = guard(file, () => fs.openSync(file, "r"));
  try {
    const buffer = Buffer.alloc(Math.min(chunkBytes, end - offset));
    let at = offset; // next byte to read
    let lineStart = offset; // file offset of pending[0]
    let pending: Buffer = Buffer.alloc(0);
    while (at < end) {
      const read = guard(file, () => fs.readSync(fd, buffer, 0, Math.min(buffer.length, end - at), at));
      if (read === 0) break; // truncated under us: stop at what exists
      at += read;
      const chunk = pending.length > 0 ? Buffer.concat([pending, buffer.subarray(0, read)]) : buffer.subarray(0, read);
      let pos = 0;
      for (let nl = chunk.indexOf(0x0a); nl !== -1; nl = chunk.indexOf(0x0a, pos)) {
        const text = guard(file, () => chunk.toString("utf8", pos, nl));
        yield { text, start: lineStart + pos, end: lineStart + nl + 1 };
        pos = nl + 1;
      }
      lineStart += pos;
      // Copy: `buffer` is reused by the next read.
      pending = Buffer.from(chunk.subarray(pos));
    }
    if (opts.tail && pending.length > 0) {
      const text = guard(file, () => pending.toString("utf8"));
      yield { text, start: lineStart, end: lineStart + pending.length };
    }
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The non-blank complete lines of bytes [offset, end), in batches of about
 * `chunkBytes`, each with the byte offset just past it — commit that offset
 * once the batch is stored and an interrupted scan resumes where it stopped.
 */
export function* lineBatches(
  file: string,
  offset: number,
  end: number,
  chunkBytes = READ_CHUNK_BYTES,
): Generator<{ offset: number; lines: string[] }> {
  let batchStart = offset;
  let committed = offset;
  let lines: string[] = [];
  for (const line of fileLines(file, offset, end, { chunkBytes })) {
    if (line.text.trim() !== "") lines.push(line.text);
    committed = line.end;
    if (committed - batchStart >= chunkBytes) {
      yield { offset: committed, lines };
      batchStart = committed;
      lines = [];
    }
  }
  if (committed > batchStart) yield { offset: committed, lines };
}

/** Parsed JSON objects of every line in bytes [0, size), trailing partial included. */
export function* jsonRecords(file: string, size: number): Generator<Record<string, unknown>> {
  for (const line of fileLines(file, 0, size, { tail: true })) {
    if (line.text.trim() === "") continue;
    const rec = parseJson(line.text);
    if (rec) yield rec;
  }
}

// -------------------------------------------------------------------
// Read errors — loud, recorded, and listed by `blackbox doctor`
// -------------------------------------------------------------------

/** Which pass over a file failed: usage rows, or session_behavior signals. */
export type ReadPass = "usage" | "behavior";

export interface ReadError {
  source: string;
  pass: ReadPass;
  file: string;
  error: string;
  at: string;
}

const READ_ERROR_PREFIX = "read_error:";

const readErrorKey = (pass: ReadPass, file: string): string => `${READ_ERROR_PREFIX}${pass}:${file}`;

/**
 * Report a file a collector could not read: log it and record it for
 * `blackbox doctor`, because its usage is missing from the store. A file that
 * vanished between listing and reading is not an error — there is nothing
 * left to count. Errors that are not read failures are rethrown. Returns
 * whether an error was recorded.
 */
export function noteReadError(
  db: Database.Database,
  source: string,
  pass: ReadPass,
  file: string,
  err: unknown,
): boolean {
  if (!(err instanceof FileReadError)) throw err;
  if (err.missing) {
    clearReadError(db, source, pass, file);
    return false;
  }
  console.error(
    `blackbox: ${source} could not read ${file} (${pass} pass): ${err.message} — its ${pass === "usage" ? "usage" : "session behavior"} is missing from the store until it reads`,
  );
  const record: Omit<ReadError, "source"> = { pass, file, error: err.message, at: nowIso() };
  putOffset(db, source, readErrorKey(pass, file), JSON.stringify(record));
  return true;
}

export function clearReadError(db: Database.Database, source: string, pass: ReadPass, file: string): void {
  // Read first: this runs for every file on every pass, and a no-op DELETE
  // still takes the write lock.
  const key = readErrorKey(pass, file);
  if (getOffset(db, source, key) !== null) deleteOffset(db, source, key);
}

/** Forget errors for files a directory scan no longer lists (deleted since). */
export function pruneReadErrors(db: Database.Database, source: string, listed: Iterable<string>): void {
  const keep = new Set(listed);
  for (const e of listReadErrors(db)) {
    if (e.source === source && !keep.has(e.file)) clearReadError(db, source, e.pass, e.file);
  }
}

export function listReadErrors(db: Database.Database): ReadError[] {
  const out: ReadError[] = [];
  for (const row of offsetsWithPrefix(db, READ_ERROR_PREFIX)) {
    const v = parseJson(row.value);
    if (!v || typeof v.file !== "string" || (v.pass !== "usage" && v.pass !== "behavior")) continue;
    out.push({
      source: row.source,
      pass: v.pass,
      file: v.file,
      error: typeof v.error === "string" ? v.error : "unknown error",
      at: typeof v.at === "string" ? v.at : "",
    });
  }
  return out;
}

export interface FileScan {
  /** Rows the file added. */
  count: number;
  /** The file had unread bytes this pass. */
  advanced: boolean;
  /** A read failed (logged and recorded). */
  failed: boolean;
}

/**
 * One pass over an append-only, byte-offset-tracked line file: hand each
 * batch of new lines to `ingest` (returns rows added) and commit the offset
 * after it, so a rescan adds nothing and a failed read keeps what it stored.
 */
export function scanAppendOnly(
  db: Database.Database,
  source: string,
  file: string,
  full: boolean,
  ingest: (lines: string[]) => number,
): FileScan {
  let size: number;
  try {
    size = fileSize(file);
  } catch (e) {
    return { count: 0, advanced: false, failed: noteReadError(db, source, "usage", file, e) };
  }
  const offset = full ? 0 : savedOffset(db, source, file);
  let count = 0;
  if (offset < size) {
    try {
      for (const batch of lineBatches(file, offset, size)) {
        count += ingest(batch.lines);
        putOffset(db, source, file, batch.offset);
      }
    } catch (e) {
      return { count, advanced: true, failed: noteReadError(db, source, "usage", file, e) };
    }
  }
  clearReadError(db, source, "usage", file);
  return { count, advanced: offset < size, failed: false };
}

export function parseJson(line: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(line);
    return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export interface ScanSummary {
  source: string;
  count: number;
  /** Files this pass could not read (logged; listed by `blackbox doctor`). */
  read_errors?: number;
  [key: string]: unknown;
}
