import fs from "node:fs";
import type Database from "better-sqlite3";
import { getOffset, putOffset } from "../store";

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

/** Read JSONL in bounded batches; retain byte offsets and incomplete UTF-8 tails. */
export function* lineBatches(file:string,offset:number,end:number,chunkBytes=8*1024*1024):Generator<{offset:number;lines:string[]}> {
  if(!Number.isInteger(chunkBytes)||chunkBytes<1)throw new Error('chunkBytes must be positive');
  const fd=fs.openSync(file,'r');let at=offset,committed=offset,pending:Buffer=Buffer.alloc(0);
  try{
    while(at<end){
      const buffer=Buffer.alloc(Math.min(chunkBytes,end-at)),read=fs.readSync(fd,buffer,0,buffer.length,at);
      if(!read)break;at+=read;
      const chunk=pending.length?Buffer.concat([pending,buffer.subarray(0,read)]):buffer.subarray(0,read);
      const {consumed,lines}=completeLines(chunk);
      pending=Buffer.from(chunk.subarray(consumed));
      if(consumed){committed+=consumed;yield {offset:committed,lines};}
    }
  }finally{fs.closeSync(fd);}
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
