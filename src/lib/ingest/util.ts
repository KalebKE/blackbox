import fs from "node:fs";
import type Database from "better-sqlite3";
import { getOffset, putOffset } from "../store";

/** Shared helpers for offset-tracked, append-only file scanning. */

export const nowIso = (): string => new Date().toISOString();

/**
 * Record the last-scan time for an adapter (coverage chip), at most once a
 * minute. An unconditional write on every pass moved the db/-wal stats every
 * scan cycle, which invalidated the page memo whether or not a single event
 * had been ingested — the cache could never survive a quiet period.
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

/** Read bytes [offset, offset+len) of a file. */
export function readFrom(path: string, offset: number, len: number): Buffer | null {
  let fd: number;
  try {
    fd = fs.openSync(path, "r");
  } catch {
    return null;
  }
  try {
    const buf = Buffer.alloc(len);
    const read = fs.readSync(fd, buf, 0, len, offset);
    return buf.subarray(0, read);
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Split a chunk into complete lines, returning bytes consumed (up to and
 * including the last newline) — a trailing partial line is left for the next
 * scan.
 */
export function completeLines(chunk: Buffer): { consumed: number; lines: string[] } {
  const lastNl = chunk.lastIndexOf(0x0a);
  if (lastNl === -1) return { consumed: 0, lines: [] };
  const consumed = lastNl + 1;
  const lines = chunk
    .subarray(0, consumed)
    .toString("utf8")
    .split("\n")
    .filter((l) => l.trim() !== "");
  return { consumed, lines };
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
  [key: string]: unknown;
}
