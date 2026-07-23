import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { insertUsageEvents, putOffset, withStore, type UsageEventRow } from "../store";
import { resolve as resolveTags } from "../tags";
import { normalizeModel } from "../model-aliases";
import { readFrom, savedOffset, stampScan, type ScanSummary } from "./util";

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
 * intact. A record still being written at buffer end is left unconsumed for
 * the next scan (offset stops at its marker).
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
    for (const file of files) {
      count += scanFile(db, file, opts.full ?? false);
    }
    stampScan(db, SOURCE);
    return { source: SOURCE, count, files: files.length };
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

function scanFile(db: Database.Database, file: string, full: boolean): number {
  let size: number;
  try {
    size = fs.statSync(file).size;
  } catch {
    return 0;
  }
  const offset = full ? 0 : savedOffset(db, SOURCE, file);
  if (offset >= size) return 0;

  const chunk = readFrom(file, offset, size - offset);
  if (chunk === null) return 0;

  const text = chunk.toString("utf8");
  const lastNl = text.lastIndexOf("\n");
  if (lastNl === -1) return 0;
  const body = text.slice(0, lastNl + 1);
  const lines = body.split("\n");

  const rows: UsageEventRow[] = [];
  // Byte length consumed; a trailing unterminated record rolls it back.
  let consumed = Buffer.byteLength(body, "utf8");

  let i = 0;
  while (i < lines.length) {
    const m = lines[i].match(MARKER);
    if (!m) {
      i += 1;
      continue;
    }
    const markerIdx = i;
    const jsonLines = ["{"];
    let j = i + 1;
    while (j < lines.length && !STATEMENT_PREFIX.test(lines[j])) {
      jsonLines.push(lines[j]);
      j += 1;
    }
    if (j >= lines.length) {
      // Record may still be streaming into the log — don't consume it.
      const upTo = lines.slice(0, markerIdx).join("\n");
      consumed = Buffer.byteLength(upTo.length > 0 ? upTo + "\n" : "", "utf8");
      break;
    }
    const row = toRow(m[1], m[2], jsonLines.join("\n"), file);
    if (row) rows.push(row);
    i = j;
  }

  for (const row of rows) {
    row.tags = resolveTags({ source: SOURCE, model: row.model }, null);
  }
  const count = insertUsageEvents(db, rows);
  putOffset(db, SOURCE, file, offset + consumed);
  return count;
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
