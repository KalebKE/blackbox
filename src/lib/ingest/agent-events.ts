import fs from "node:fs";
import crypto from "node:crypto";
import type Database from "better-sqlite3";
import { paths } from "../config";
import { insertAgentEvents, putOffset, withStore, type AgentEventRow } from "../store";
import { completeLines, parseJson, readFrom, savedOffset, stampScan, type ScanSummary } from "./util";

/**
 * Ingest agent lifecycle events dropped by the harness hooks
 * (hooks/blackbox_hook.py) into the agent_events table.
 *
 * Same file-drop contract as session-tags: the hook appends a line and walks
 * away, so events survive the dashboard being down, and a byte-offset cursor
 * makes rescans cheap. Unparseable or unversioned lines are skipped rather
 * than failing the pass — a half-written line at the tail is normal (the
 * emitter writes atomically, but the file may be read mid-append) and
 * `completeLines` already refuses to consume a trailing partial.
 */

export const SOURCE = "agent-events";

export interface AgentEventsOpts {
  path?: string;
  storePath?: string;
  full?: boolean;
}

export function scan(opts: AgentEventsOpts = {}): ScanSummary {
  const path = opts.path ?? paths.agentEvents();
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
    return 0; // no hooks installed — the normal state for a fresh setup
  }
  const offset = full ? 0 : savedOffset(db, SOURCE, path);
  if (offset >= size) return 0;

  const chunk = readFrom(path, offset, size - offset);
  if (chunk === null) return 0;
  const { consumed, lines } = completeLines(chunk);

  const rows: AgentEventRow[] = [];
  for (const line of lines) {
    const row = toRow(line);
    if (row !== null) rows.push(row);
  }
  const inserted = insertAgentEvents(db, rows);
  putOffset(db, SOURCE, path, offset + consumed);
  return inserted;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

/** One JSONL line → a store row, or null when it is not a v1 event. */
export function toRow(line: string): AgentEventRow | null {
  const o = parseJson(line);
  if (!o || o.v !== 1) return null; // unknown protocol: skip, never guess
  const provider = str(o.provider);
  const sessionId = str(o.session_id);
  const event = str(o.event);
  const ts = str(o.ts);
  if (!provider || !sessionId || !event || !ts) return null;

  // The emitter stamps a uuid per event; hash the line only as a fallback so
  // a hand-written or older line still dedups deterministically on rescan.
  const id = str(o.id) ?? crypto.createHash("sha256").update(line).digest("hex").slice(0, 32);

  return {
    ts,
    ms: typeof o.ms === "number" ? o.ms : null,
    provider,
    session_id: sessionId,
    agent_id: str(o.agent_id) ?? "main",
    event,
    tool: str(o.tool),
    state: str(o.state),
    activity: str(o.activity),
    success: typeof o.success === "boolean" ? o.success : null,
    cwd: str(o.cwd),
    dedup_key: `${SOURCE}:${id}`,
  };
}
