import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import { config } from "../db";
import {
  getOffset,
  getSessionTags,
  insertUsageEvents,
  putOffset,
  withStore,
  type UsageEventRow,
} from "../store";
import { resolve as resolveTags } from "../tags";
import { classify } from "./attribution";
import { parseJson, stampScan, type ScanSummary } from "./util";
import { runBehavior } from "./behavior";

/**
 * Ingest Codex rollouts ({root}/**\/rollout-*.jsonl) into usage_events.
 *
 * A rollout is ONE session whose total_token_usage is cumulative (last
 * token_count event wins). A growing session folds as DELTAS against the
 * cursor (`ingest_offsets`, cursor_key = session id, value
 * "uncached,cached,output,reasoning[,effort]" — the 5th field persists the
 * last-seen requested effort, backward-compatible with 4-field cursors).
 * `requested_effort` comes from the LAST turn_context (the operator can
 * change effort mid-session; the latest setting governs the newest tokens).
 */

export const SOURCE = "codex";

export interface CodexOpts {
  root?: string;
  storePath?: string;
  full?: boolean;
}

interface Cumulative {
  uncached: number;
  cached: number;
  output: number;
  reasoning: number;
  effort: string | null;
}

interface Parsed {
  id: string | null;
  cwd: string;
  model: string | null;
  effort: string | null;
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  timestamp: string | null;
}

export function scan(opts: CodexOpts = {}): ScanSummary {
  const root = opts.root ?? config.codexRoot();
  const files = listRollouts(root);

  return withStore((db) => {
    let count = 0;
    let scannedFiles = 0;
    for (const file of files) {
      runBehavior(db, "codex", file);
      const n = scanFile(db, file, opts.full ?? false);
      if (n !== null) {
        scannedFiles += 1;
        count += n;
      }
    }
    stampScan(db, SOURCE);
    return { source: SOURCE, count, files: files.length, scanned_files: scannedFiles };
  }, opts.storePath);
}

export function listRollouts(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && e.name.startsWith("rollout-") && e.name.endsWith(".jsonl"))
        out.push(p);
    }
  };
  walk(root);
  return out;
}

function scanFile(db: Database.Database, file: string, full: boolean): number | null {
  const parsed = parseRollout(file);
  if (parsed === null) return null;

  const sessionId = parsed.id ?? file;
  const saved = savedCumulative(db, sessionId);
  const last = full
    ? { uncached: 0, cached: 0, output: 0, reasoning: 0, effort: null }
    : saved;
  const effort = parsed.effort ?? saved.effort;

  const uncached = Math.max(parsed.input_tokens - parsed.cached_input_tokens, 0);
  const cumulative: Cumulative = {
    uncached,
    cached: parsed.cached_input_tokens,
    output: parsed.output_tokens,
    reasoning: parsed.reasoning_tokens,
    effort,
  };

  const delta = {
    uncached: Math.max(cumulative.uncached - last.uncached, 0),
    cached: Math.max(cumulative.cached - last.cached, 0),
    output: Math.max(cumulative.output - last.output, 0),
    reasoning: Math.max(cumulative.reasoning - last.reasoning, 0),
  };

  if (delta.uncached === 0 && delta.cached === 0 && delta.output === 0 && delta.reasoning === 0) {
    putCumulative(db, sessionId, cumulative);
    return null;
  }

  const total = cumulative.uncached + cumulative.cached + cumulative.output + cumulative.reasoning;
  const attr = classify(parsed.cwd, SOURCE);

  const row: UsageEventRow = {
    ts: parsed.timestamp,
    source: attr.source,
    lane: attr.lane,
    agent: "codex",
    model: parsed.model,
    session_id: sessionId,
    project: attr.project,
    input_tokens: delta.uncached,
    output_tokens: delta.output,
    cache_read_tokens: delta.cached,
    cache_write_tokens: 0,
    reasoning_tokens: delta.reasoning,
    requested_effort: effort,
    cost_usd_reported: null,
    work_ref: attr.work_ref,
    raw_ref: parsed.cwd,
    cwd: parsed.cwd,
    dedup_key: `${SOURCE}:${sessionId}:${total}`,
  };
  row.tags = resolveTags(
    {
      source: row.source,
      session_id: row.session_id,
      cwd: row.cwd,
      model: row.model,
      project: row.project,
    },
    getSessionTags(db, row.source, row.session_id),
  );

  const n = insertUsageEvents(db, [row]);
  putCumulative(db, sessionId, cumulative);
  return n;
}

export function parseRollout(file: string): Parsed | null {
  let content: string;
  try {
    content = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }

  let id: string | null = null;
  let cwd: string | null = null;
  let modelTurn: string | null = null;
  let modelMeta: string | null = null;
  let effort: string | null = null;
  let timestamp: string | null = null;
  let final: {
    input_tokens: number;
    cached_input_tokens: number;
    output_tokens: number;
    reasoning_tokens: number;
  } | null = null;

  for (const line of content.split("\n")) {
    if (line.trim() === "") continue;
    const rec = parseJson(line);
    if (!rec) continue;
    const payload = rec.payload as Record<string, unknown> | undefined;

    if (rec.type === "session_meta" && payload) {
      if (id === null && typeof payload.id === "string") id = payload.id;
      if (cwd === null && typeof payload.cwd === "string") cwd = payload.cwd;
      if (modelMeta === null && typeof payload.model === "string") modelMeta = payload.model;
      if (timestamp === null) {
        if (typeof rec.timestamp === "string") timestamp = rec.timestamp;
        else if (typeof payload.timestamp === "string") timestamp = payload.timestamp;
      }
    } else if (rec.type === "turn_context" && payload) {
      if (modelTurn === null && typeof payload.model === "string") modelTurn = payload.model;
      if (typeof payload.effort === "string") effort = payload.effort; // last wins
    } else if (rec.type === "event_msg" && payload && payload.type === "token_count") {
      const info = payload.info as Record<string, unknown> | undefined;
      const usage = (info?.total_token_usage ?? {}) as Record<string, unknown>;
      final = {
        input_tokens: int(usage.input_tokens),
        cached_input_tokens: int(usage.cached_input_tokens),
        output_tokens: int(usage.output_tokens),
        reasoning_tokens: int(usage.reasoning_output_tokens),
      };
    }
  }

  if (cwd === null || final === null) return null;
  return {
    id,
    cwd,
    model: modelTurn ?? modelMeta,
    effort,
    timestamp,
    ...final,
  };
}

function savedCumulative(db: Database.Database, sessionId: string): Cumulative {
  const v = getOffset(db, SOURCE, sessionId);
  if (v == null) return { uncached: 0, cached: 0, output: 0, reasoning: 0, effort: null };
  const parts = v.split(",");
  if (parts.length === 4 || parts.length === 5) {
    return {
      uncached: toInt(parts[0]),
      cached: toInt(parts[1]),
      output: toInt(parts[2]),
      reasoning: toInt(parts[3]),
      effort: parts.length === 5 && parts[4] !== "" ? parts[4] : null,
    };
  }
  return { uncached: 0, cached: 0, output: 0, reasoning: 0, effort: null };
}

function putCumulative(db: Database.Database, sessionId: string, c: Cumulative): void {
  const base = `${c.uncached},${c.cached},${c.output},${c.reasoning}`;
  putOffset(db, SOURCE, sessionId, c.effort ? `${base},${c.effort}` : base);
}

function int(n: unknown): number {
  return typeof n === "number" && Number.isFinite(n) ? Math.trunc(n) : 0;
}

function toInt(s: string): number {
  const n = parseInt(s, 10);
  return Number.isNaN(n) ? 0 : n;
}
