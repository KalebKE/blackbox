import fs from "node:fs";
import crypto from "node:crypto";
import type Database from "better-sqlite3";
import { config } from "../db";
import { insertUsageEvents, putOffset, withStore, type UsageEventRow } from "../store";
import { resolve as resolveTags } from "../tags";
import { completeLines, nowIso, parseJson, readFrom, savedOffset, stampScan, type ScanSummary } from "./util";

/**
 * Ingest the OMEGA litellm proxy's spend log into usage_events.
 *
 * The proxy-side half lives OUTSIDE this repo: ~/.omega/blackbox_logger.py
 * (a litellm CustomLogger) appends one JSON line per successful completion to
 * ~/.omega/blackbox-usage.jsonl. Covers every model routed through the proxy
 * without blackbox knowing the vendor; works while the server is down
 * (file drop). litellm's own computed cost is stored as cost_usd_reported
 * (takes precedence over rate-table pricing). Proxy events carry no
 * cwd/session, so tags resolve to the source-name default ("litellm") unless
 * a rules entry says otherwise.
 */

export const SOURCE = "litellm";

export interface LitellmOpts {
  path?: string;
  storePath?: string;
  full?: boolean;
}

export function scan(opts: LitellmOpts = {}): ScanSummary {
  const path = opts.path ?? config.litellmLogPath();
  return withStore((db) => {
    const count = scanFile(db, path, opts.full ?? false);
    stampScan(db, SOURCE);
    return { source: SOURCE, count };
  }, opts.storePath);
}

function scanFile(db: Database.Database, path: string, full: boolean): number {
  let size: number;
  try {
    size = fs.statSync(path).size;
  } catch {
    return 0;
  }
  const offset = full ? 0 : savedOffset(db, SOURCE, path);
  if (offset >= size) return 0;

  const chunk = readFrom(path, offset, size - offset);
  if (chunk === null) return 0;
  const { consumed, lines } = completeLines(chunk);

  const rows: UsageEventRow[] = [];
  for (const line of lines) {
    const row = toRow(line, path);
    if (row) rows.push(row);
  }
  const count = insertUsageEvents(db, rows);
  putOffset(db, SOURCE, path, offset + consumed);
  return count;
}

function toRow(line: string, path: string): UsageEventRow | null {
  const obj = parseJson(line);
  if (!obj || typeof obj.model !== "string") return null;

  return {
    ts: typeof obj.ts === "string" ? obj.ts : nowIso(),
    source: SOURCE,
    lane: null,
    agent: SOURCE,
    model: obj.model,
    session_id: null,
    project: null,
    input_tokens: int(obj.input_tokens),
    output_tokens: int(obj.output_tokens),
    cache_read_tokens: int(obj.cache_read_tokens),
    cache_write_tokens: 0,
    reasoning_tokens: 0,
    cost_usd_reported: typeof obj.cost_usd === "number" ? obj.cost_usd : null,
    work_ref: null,
    raw_ref: path,
    cwd: null,
    dedup_key: dedupKey(obj, line),
    tags: resolveTags({ source: SOURCE, model: obj.model }, null),
  };
}

function dedupKey(obj: Record<string, unknown>, line: string): string {
  const id = obj.litellm_call_id;
  if (typeof id === "string" && id !== "") return `litellm:${id}`;
  return `litellm:sha:${crypto.createHash("sha256").update(line).digest("hex")}`;
}

function int(n: unknown): number {
  if (typeof n === "number" && Number.isFinite(n)) return Math.trunc(n);
  return 0;
}
