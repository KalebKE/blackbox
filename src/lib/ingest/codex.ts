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
import {
  clearReadError,
  fileSize,
  jsonRecords,
  noteReadError,
  pruneReadErrors,
  stampScan,
  type ScanSummary,
} from "./util";
import { runBehavior } from "./behavior";

/**
 * Ingest Codex rollouts ({root}/**\/rollout-*.jsonl) into usage_events.
 *
 * A rollout is ONE session whose total_token_usage is cumulative. Every
 * `token_count` snapshot past the cursor becomes a DELTA row stamped with
 * that snapshot's OWN timestamp — a multi-day session books usage to the
 * days it happened, not to its opening day. The cursor (`ingest_offsets`,
 * cursor_key = session id, value "uncached,cached,output,reasoning[,effort]",
 * all RAW cumulative values) marks how far we've folded; snapshots at or
 * below the saved raw total are already ingested and skipped.
 *
 * Two normalizations on the way in:
 * - `total_token_usage.output_tokens` CONTAINS reasoning_output_tokens
 *   (Responses API: input + output == total). Stored output is the VISIBLE
 *   remainder so output + reasoning never double-counts — the same column
 *   semantics lmstudio.ts uses. Verified on 9,292/9,292 token_count
 *   snapshots across 300 rollouts, holding for BOTH the `openai` and
 *   `litellm` providers — no rollout was found where reasoning was a
 *   sibling of output rather than nested inside it.
 * - Sessions with session_meta.model_provider === "litellm" ran through the
 *   local LiteLLM proxy, whose own log is ingested per-request with reported
 *   costs; emitting them here would count every call twice. Skipped.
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

interface Snapshot {
  ts: string | null;
  model: string | null;
  effort: string | null;
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number; // raw — includes reasoning
  reasoning_tokens: number;
}

interface Parsed {
  id: string | null;
  cwd: string;
  provider: string | null;
  snapshots: Snapshot[];
}

export function scan(opts: CodexOpts = {}): ScanSummary {
  const root = opts.root ?? config.codexRoot();
  const files = listRollouts(root);

  return withStore((db) => {
    let count = 0;
    let scannedFiles = 0;
    let readErrors = 0;
    for (const file of files) {
      if (runBehavior(db, "codex", file) === "error") readErrors += 1;
      const n = scanFile(db, file, opts.full ?? false);
      if (n === "error") readErrors += 1;
      else if (n !== null) {
        scannedFiles += 1;
        count += n;
      }
    }
    pruneReadErrors(db, SOURCE, files);
    stampScan(db, SOURCE);
    return {
      source: SOURCE,
      count,
      files: files.length,
      scanned_files: scannedFiles,
      read_errors: readErrors,
    };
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

function scanFile(db: Database.Database, file: string, full: boolean): number | null | "error" {
  let parsed: Parsed | null;
  try {
    parsed = parseRollout(file);
  } catch (e) {
    return noteReadError(db, SOURCE, "usage", file, e) ? "error" : null;
  }
  clearReadError(db, SOURCE, "usage", file);
  if (parsed === null) return null;
  // Proxied sessions are the litellm adapter's rows, not ours (see header).
  if (parsed.provider === "litellm") return null;

  const sessionId = parsed.id ?? file;
  const saved = savedCumulative(db, sessionId);
  const attr = classify(parsed.cwd, SOURCE, parsed.id);
  const sessionTags = getSessionTags(db, attr.source, sessionId);

  let last: Cumulative = full
    ? { uncached: 0, cached: 0, output: 0, reasoning: 0, effort: saved.effort }
    : saved;
  let lastTotal = last.uncached + last.cached + last.output + last.reasoning;

  let count = 0;
  for (const snap of parsed.snapshots) {
    const uncached = Math.max(snap.input_tokens - snap.cached_input_tokens, 0);
    const cum: Cumulative = {
      uncached,
      cached: snap.cached_input_tokens,
      output: snap.output_tokens,
      reasoning: snap.reasoning_tokens,
      effort: snap.effort ?? last.effort,
    };
    const total = cum.uncached + cum.cached + cum.output + cum.reasoning;
    // At-or-below the cursor total: already folded on an earlier pass.
    if (total <= lastTotal) {
      last = { ...last, effort: cum.effort };
      continue;
    }

    const delta = {
      uncached: Math.max(cum.uncached - last.uncached, 0),
      cached: Math.max(cum.cached - last.cached, 0),
      output: Math.max(cum.output - last.output, 0),
      reasoning: Math.max(cum.reasoning - last.reasoning, 0),
    };
    last = cum;
    lastTotal = total;

    const row: UsageEventRow = {
      ts: snap.ts,
      source: attr.source,
      lane: attr.lane,
      agent: "codex",
      model: snap.model,
      session_id: sessionId,
      project: attr.project,
      input_tokens: delta.uncached,
      // Visible output only — the raw counter includes reasoning.
      output_tokens: Math.max(delta.output - delta.reasoning, 0),
      cache_read_tokens: delta.cached,
      cache_write_tokens: 0,
      reasoning_tokens: delta.reasoning,
      requested_effort: cum.effort,
      cost_usd_reported: null,
      work_ref: attr.work_ref,
      raw_ref: parsed.cwd,
      cwd: parsed.cwd,
      // Keyed on the RAW cumulative total: strictly increasing across
      // snapshots, and identical to the pre-snapshot scheme's final key, so
      // rescans collide with existing rows instead of inflating.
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
      sessionTags,
    );
    count += insertUsageEvents(db, [row]);
  }

  putCumulative(db, sessionId, last);
  return count > 0 ? count : null;
}

/**
 * Fold a rollout into its session facts and token snapshots, streaming it
 * line by line so a rollout of any size parses (they reach gigabytes). Null
 * when it is not a usable rollout; a FileReadError when it cannot be read.
 */
export function parseRollout(file: string): Parsed | null {
  let id: string | null = null;
  let cwd: string | null = null;
  let provider: string | null = null;
  let modelMeta: string | null = null;
  let model: string | null = null; // last turn_context model in effect
  let effort: string | null = null; // last turn_context effort in effect
  let sessionTs: string | null = null;
  const snapshots: Snapshot[] = [];

  for (const rec of jsonRecords(file, fileSize(file))) {
    const payload = rec.payload as Record<string, unknown> | undefined;

    if (rec.type === "session_meta" && payload) {
      if (id === null && typeof payload.id === "string") id = payload.id;
      if (cwd === null && typeof payload.cwd === "string") cwd = payload.cwd;
      if (provider === null && typeof payload.model_provider === "string")
        provider = payload.model_provider;
      if (modelMeta === null && typeof payload.model === "string") modelMeta = payload.model;
      if (sessionTs === null) {
        if (typeof rec.timestamp === "string") sessionTs = rec.timestamp;
        else if (typeof payload.timestamp === "string") sessionTs = payload.timestamp;
      }
    } else if (rec.type === "turn_context" && payload) {
      if (typeof payload.model === "string") model = payload.model; // last wins
      if (typeof payload.effort === "string") effort = payload.effort; // last wins
    } else if (rec.type === "event_msg" && payload && payload.type === "token_count") {
      const info = payload.info as Record<string, unknown> | undefined;
      const usage = (info?.total_token_usage ?? {}) as Record<string, unknown>;
      snapshots.push({
        ts: typeof rec.timestamp === "string" ? rec.timestamp : sessionTs,
        model: model ?? modelMeta,
        effort,
        input_tokens: int(usage.input_tokens),
        cached_input_tokens: int(usage.cached_input_tokens),
        output_tokens: int(usage.output_tokens),
        reasoning_tokens: int(usage.reasoning_output_tokens),
      });
    }
  }

  if (cwd === null || snapshots.length === 0) return null;

  // A rollout can log dozens of token_count events before its first
  // turn_context, so the "model in effect right now" is unknown for the
  // opening snapshots. Backfill them from the first model the file names
  // anywhere: a session cannot have been served by a model it never
  // mentions, and leaving them null prices real spend at $0 and drops it
  // out of every per-model cut. Later snapshots keep their own model, so a
  // mid-session /model switch is still recorded where it happens.
  const firstModel = snapshots.find((s) => s.model !== null)?.model ?? modelMeta;
  for (const s of snapshots) s.model ??= firstModel;

  return { id, cwd, provider, snapshots };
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
