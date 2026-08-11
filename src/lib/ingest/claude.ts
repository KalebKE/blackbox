import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import { config } from "../db";
import {
  getSessionTags,
  insertUsageEvents,
  putOffset,
  withStore,
  type UsageEventRow,
} from "../store";
import { resolve as resolveTags } from "../tags";
import { classify } from "./attribution";
import { completeLines, parseJson, readFrom, savedOffset, stampScan, type ScanSummary } from "./util";
import { runBehavior } from "./behavior";

/**
 * Ingest Claude Code transcripts ({root}/**\/*.jsonl) into usage_events.
 *
 * One row per billed assistant message, deduped on message.id + requestId
 * (a message reappears across resumed/forked transcripts). Thinking blocks
 * are transcript ground truth — thinking_chars/thinking_turns stamp the depth
 * signal (the API folds thinking into output_tokens). Byte-offset incremental
 * per file; transcripts are append-only.
 */

export const SOURCE = "claude";

export interface ClaudeOpts {
  root?: string;
  storePath?: string;
  full?: boolean;
}

export function scan(opts: ClaudeOpts = {}): ScanSummary {
  const root = opts.root ?? config.claudeRoot();
  const files = listTranscripts(root);

  return withStore((db) => {
    let count = 0;
    let scannedFiles = 0;
    for (const file of files) {
      // Independent size-guarded behavior pass; cheap no-op on unchanged files.
      runBehavior(db, "claude", file);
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

export function listTranscripts(root: string): string[] {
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
      else if (e.isFile() && e.name.endsWith(".jsonl")) out.push(p);
    }
  };
  walk(root);
  return out;
}

function scanFile(db: Database.Database, file: string, full: boolean): number | null {
  let size: number;
  try {
    size = fs.statSync(file).size;
  } catch {
    return null;
  }
  const offset = full ? 0 : savedOffset(db, SOURCE, file);
  if (offset >= size) return null;

  const chunk = readFrom(file, offset, size - offset);
  if (chunk === null) return null;
  const { consumed, lines } = completeLines(chunk);

  const rows: UsageEventRow[] = [];
  for (const line of lines) {
    const row = parseLine(line);
    if (row) rows.push(row);
  }
  for (const row of rows) {
    row.tags = tagsFor(db, row);
  }
  const count = insertUsageEvents(db, rows);
  putOffset(db, SOURCE, file, offset + consumed);
  return count;
}

export function parseLine(line: string): UsageEventRow | null {
  const obj = parseJson(line);
  if (!obj || obj.type !== "assistant") return null;
  const msg = obj.message;
  if (typeof msg !== "object" || msg === null) return null;
  return rowFrom(obj, msg as Record<string, unknown>);
}

/**
 * The 1-hour-TTL slice of cache creation.
 *
 * `usage.cache_creation_input_tokens` is the TOTAL; the breakdown lives in
 * `usage.cache_creation.{ephemeral_1h,ephemeral_5m}_input_tokens`. Anthropic
 * bills 1h writes at 2x input vs 1.25x for the 5m default, and in practice
 * ~98% of this fleet's writes are 1h — collapsing them understates cost.
 * Older transcripts predate the sub-object; they report 0 and bill entirely
 * at the 5m rate, which is what they actually were.
 */
function cacheWrite1h(u: Record<string, unknown>): number {
  const cc = u.cache_creation;
  if (typeof cc !== "object" || cc === null) return 0;
  return num((cc as Record<string, unknown>).ephemeral_1h_input_tokens);
}

function rowFrom(obj: Record<string, unknown>, msg: Record<string, unknown>): UsageEventRow | null {
  const usage = msg.usage;
  const msgId = msg.id;
  const requestId = obj.requestId;
  const model = msg.model;

  if (
    typeof usage !== "object" ||
    usage === null ||
    typeof msgId !== "string" ||
    typeof requestId !== "string" ||
    !billableModel(model)
  ) {
    return null;
  }

  const u = usage as Record<string, unknown>;
  const cwd = typeof obj.cwd === "string" ? obj.cwd : null;
  const attr = classify(cwd, SOURCE);
  const { chars, turns } = thinkingStats(msg.content);

  return {
    ts: typeof obj.timestamp === "string" ? obj.timestamp : null,
    source: attr.source,
    lane: attr.lane,
    agent: "claude-code",
    model: model as string,
    session_id:
      typeof obj.sessionId === "string"
        ? obj.sessionId
        : typeof obj.session_id === "string"
          ? obj.session_id
          : null,
    project: attr.project,
    input_tokens: num(u.input_tokens),
    output_tokens: num(u.output_tokens),
    cache_read_tokens: num(u.cache_read_input_tokens),
    cache_write_tokens: num(u.cache_creation_input_tokens),
    cache_write_1h_tokens: cacheWrite1h(u),
    reasoning_tokens: 0,
    thinking_chars: chars,
    thinking_turns: turns,
    // Claude Code carries the effort at the TOP LEVEL of the assistant
    // record, beside the usage it is billed for — not inside `message` like
    // the model. Only codex's scanner read an effort, so every Claude model
    // collapsed into a single "—" arm and the harness doing most of the work
    // was the one that could not be compared across efforts.
    requested_effort: typeof obj.effort === "string" && obj.effort !== "" ? obj.effort : null,
    cost_usd_reported: null,
    work_ref: attr.work_ref,
    raw_ref: cwd,
    cwd,
    dedup_key: `${SOURCE}:${msgId}:${requestId}`,
  };
}

// Thinking blocks are transcript ground truth for Claude. Newer harness
// versions REDACT the thinking text (empty string + signature), so presence
// (turns) counts on the block itself while chars stay 0 for redacted blocks —
// depth is only measurable for clear-text-era transcripts.
function thinkingStats(content: unknown): { chars: number; turns: number } {
  if (!Array.isArray(content)) return { chars: 0, turns: 0 };
  let chars = 0;
  let present = false;
  for (const block of content) {
    if (
      typeof block === "object" &&
      block !== null &&
      (block as Record<string, unknown>).type === "thinking"
    ) {
      present = true;
      const t = (block as Record<string, unknown>).thinking;
      if (typeof t === "string") chars += t.length;
    }
  }
  return { chars, turns: present ? 1 : 0 };
}

function billableModel(model: unknown): model is string {
  return typeof model === "string" && model !== "" && model !== "<synthetic>";
}

function num(n: unknown): number {
  if (typeof n === "number") return Math.trunc(n);
  return 0;
}

// Explicit session tags (keyed on the event's ATTRIBUTED source + session)
// win, else rules/defaults over the raw facts.
function tagsFor(db: Database.Database, row: UsageEventRow): string[] {
  const sessionTags = getSessionTags(db, row.source, row.session_id);
  return resolveTags(
    {
      source: row.source,
      session_id: row.session_id,
      cwd: row.cwd,
      model: row.model,
      project: row.project,
    },
    sessionTags,
  );
}
