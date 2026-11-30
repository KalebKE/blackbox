import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { insertUsageEvents, putOffset, withStore, type UsageEventRow } from "../store";
import { resolve as resolveTags } from "../tags";
import { normalizeModel } from "../model-aliases";
import {
  clearReadError,
  fileLines,
  fileSize,
  noteReadError,
  pruneReadErrors,
  savedOffset,
  stampScan,
  type FileScan,
  type ScanSummary,
} from "./util";

/**
 * Ingest LM Studio's own server logs (`~/.lmstudio/server-logs/YYYY-MM/*.log`)
 * into usage_events — ZERO client changes: LM Studio already writes a full
 * `Generated prediction: {...}` response record (id, created, model, usage
 * incl. reasoning tokens) per completion.
 *
 * Parsing: a record starts at a `[ts][INFO][model] Generated prediction: {`
 * line; continuation lines carry no `[20..]` prefix, so the JSON is
 * accumulated until the next prefixed log statement. Interleaved DEBUG
 * statements from parallel slots always carry prefixes, so records stay
 * intact. The log streams line by line, so its size does not matter. A
 * record still being written at end of file is left unconsumed for the next
 * scan (offset stops at its marker).
 *
 * Local models price at $0 via the rates fallback (not hosted-like) unless
 * overridden. Tags default to ["lmstudio"] (no cwd), rules can re-bucket.
 */

export const SOURCE = "lmstudio";

const MARKER = /^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\]\[INFO\]\[(.+?)\] Generated prediction: \{\s*$/;
const STATEMENT_PREFIX = /^\[20\d{2}-\d{2}-\d{2} /;

export interface LmStudioOpts {
  root?: string;
  storePath?: string;
  full?: boolean;
}

export function defaultRoot(): string {
  return (
    process.env.BLACKBOX_LMSTUDIO_LOGS ?? path.join(os.homedir(), ".lmstudio", "server-logs")
  );
}

export function scan(opts: LmStudioOpts = {}): ScanSummary {
  const root = opts.root ?? defaultRoot();
  const files = listLogs(root);

  return withStore((db) => {
    let count = 0;
    let readErrors = 0;
    for (const file of files) {
      const r = scanFile(db, file, opts.full ?? false);
      count += r.count;
      if (r.failed) readErrors += 1;
    }
    pruneReadErrors(db, SOURCE, files);
    stampScan(db, SOURCE);
    return { source: SOURCE, count, files: files.length, read_errors: readErrors };
  }, opts.storePath);
}

export function listLogs(root: string): string[] {
  const out: string[] = [];
  let months: fs.Dirent[];
  try {
    months = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const m of months) {
    if (!m.isDirectory()) continue;
    const dir = path.join(root, m.name);
    try {
      for (const f of fs.readdirSync(dir)) {
        if (f.endsWith(".log")) out.push(path.join(dir, f));
      }
    } catch {
      continue;
    }
  }
  return out.sort();
}

/** Rows held before a commit; a log can carry many thousands of records. */
const COMMIT_ROWS = 1000;

function scanFile(db: Database.Database, file: string, full: boolean): FileScan {
  let size: number;
  try {
    size = fileSize(file);
  } catch (e) {
    return { count: 0, advanced: false, failed: noteReadError(db, SOURCE, "usage", file, e) };
  }
  const offset = full ? 0 : savedOffset(db, SOURCE, file);
  if (offset >= size) {
    clearReadError(db, SOURCE, "usage", file);
    return { count: 0, advanced: false, failed: false };
  }

  let count = 0;
  const rows: UsageEventRow[] = [];
  // Byte offset past the last line handled outside any record — where the
  // next scan resumes. Never inside a record, so one is never half-read.
  let committed = offset;
  let record: { ts: string; model: string; start: number; json: string[] } | null = null;
  const commit = (): void => {
    for (const row of rows) row.tags = resolveTags({ source: SOURCE, model: row.model }, null);
    count += insertUsageEvents(db, rows.splice(0));
    putOffset(db, SOURCE, file, committed);
  };

  try {
    for (const line of fileLines(file, offset, size)) {
      if (record) {
        if (!STATEMENT_PREFIX.test(line.text)) {
          record.json.push(line.text);
          continue;
        }
        const row = toRow(record.ts, record.model, record.json.join("\n"), file);
        if (row) rows.push(row);
        record = null;
      }
      const m = line.text.match(MARKER);
      if (m) {
        record = { ts: m[1], model: m[2], start: line.start, json: ["{"] };
        continue;
      }
      committed = line.end;
      if (rows.length >= COMMIT_ROWS) commit();
    }
  } catch (e) {
    commit();
    return { count, advanced: true, failed: noteReadError(db, SOURCE, "usage", file, e) };
  }
  // A record still open at end of file may still be streaming into the log —
  // leave it, from its marker on, for the next scan.
  if (record) committed = record.start;
  commit();
  clearReadError(db, SOURCE, "usage", file);
  return { count, advanced: true, failed: false };
}

interface Prediction {
  id?: string;
  created?: number;
  model?: string;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
    completion_tokens_details?: { reasoning_tokens?: number };
  };
}

function toRow(
  localTs: string,
  logModel: string,
  json: string,
  file: string,
): UsageEventRow | null {
  let p: Prediction;
  try {
    p = JSON.parse(json) as Prediction;
  } catch {
    return null;
  }
  const usage = p.usage;
  if (!usage) return null;

  const ts =
    typeof p.created === "number"
      ? new Date(p.created * 1000).toISOString()
      : new Date(localTs.replace(" ", "T")).toISOString();

  const cached = usage.prompt_tokens_details?.cached_tokens ?? 0;
  const reasoning = usage.completion_tokens_details?.reasoning_tokens ?? 0;

  return {
    ts,
    source: SOURCE,
    lane: null,
    agent: SOURCE,
    model: normalizeModel(p.model ?? logModel),
    session_id: null,
    project: null,
    input_tokens: Math.max((usage.prompt_tokens ?? 0) - cached, 0),
    output_tokens: Math.max((usage.completion_tokens ?? 0) - reasoning, 0),
    cache_read_tokens: cached,
    cache_write_tokens: 0,
    reasoning_tokens: reasoning,
    cost_usd_reported: null,
    work_ref: null,
    raw_ref: file,
    cwd: null,
    dedup_key:
      typeof p.id === "string" && p.id !== ""
        ? `${SOURCE}:${p.id}`
        : `${SOURCE}:${localTs}:${logModel}:${usage.prompt_tokens}:${usage.completion_tokens}`,
  };
}
