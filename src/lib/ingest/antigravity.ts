import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type Database from "better-sqlite3";
import { config, openReadonly } from "../db";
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
import { Message, timestamp } from "./protowire";
import { stampScan, type ScanSummary } from "./util";

/**
 * Ingest Google Antigravity CLI (`agy`) usage from its own conversation
 * stores: `{root}/conversations/<conversation id>.db`.
 *
 * Every agy conversation — the interactive TUI, print mode, Skeleton Crew's
 * workflow nodes (print mode under the host's sign-in) and agy's own
 * subagents — is a SQLite file whose `steps` rows carry protobuf metadata.
 * A step that made a model call (planner responses; context compactions)
 * holds that call's usage record at field 9. agy publishes no schema; the
 * field numbers below were read off the wire and checked against print
 * mode's stream-json `usage` for the same calls (exact on input, output,
 * thinking and cache reads), and against the conversation's generation
 * records (`gen_metadata`) for all 869 calls on the machine they came from.
 *
 *   usage  1 model (enum)   2 input (excludes cache reads)   3 output (includes
 *          thinking)   4 cache writes   5 cache reads   9 thinking
 *          11 response id (7 and 12 repeat it)
 *   step   1 created   7 / 8 completed (Timestamp)   9 usage   11 model (enum)
 *
 * The usage record names its model only by an enum; the conversation's
 * `gen_metadata` rows map it to the model id (1.19, `gemini-4-neon`) and its
 * label (1.21, `Gemini 4 Neon (XHigh)`, which carries the effort). Those
 * rows hold the full prompt (~70 KB each), so they are read only for an enum
 * not seen yet, from a per-conversation cursor; every mapping also lands in a
 * machine-wide map for conversations whose generation records are gone.
 *
 * One row per call, `dedup_key = antigravity:<response id>`: a response id is
 * the provider's, so a forked or copied conversation cannot count a call
 * twice. Output is stored visible-only (thinking moves to reasoning_tokens),
 * the column semantics codex.ts uses. agy reports no cost. Sessions are the
 * ROOT conversation: a subagent's calls book to the conversation that
 * spawned it, as Claude Code's subagent transcripts do. The workspace comes
 * from `conversation_summaries.db`, else the conversation's own trajectory
 * metadata, and attribution runs through `classify` like every transcript
 * harness (Skeleton Crew records agy's conversation id as the terminal's
 * `model_session_id`).
 *
 * Conversations are WAL databases: a file is re-read when the size or mtime
 * of it or its `-wal` changes. Each re-read decodes only the step metadata
 * column (a few hundred bytes per step) and skips calls already stored.
 */

export const SOURCE = "antigravity";
const AGENT = "antigravity";

const CONVERSATION_FILE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.db$/i;
const EFFORT_LABEL = /\((minimal|low|medium|high|xhigh|max)\)\s*$/i;
const EFFORT_SUFFIX = /^-(minimal|low|medium|high|xhigh|max)$/i;
const MAX_NESTING = 8;

export interface AntigravityOpts {
  root?: string;
  storePath?: string;
  full?: boolean;
}

export interface StepUsage {
  model_enum: number | null;
  input_tokens: number;
  /** Includes thinking_tokens, as agy reports it. */
  output_tokens: number;
  thinking_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  response_id: string | null;
  ts: string | null;
}

interface ModelName {
  model: string | null;
  effort: string | null;
}

type ModelMap = Record<string, ModelName>;

interface Conversation {
  id: string;
  file: string;
  stamp: string;
  cwd: string | null;
  calls: { idx: number; usage: StepUsage }[];
  models: ModelMap;
}

interface SummaryEntry {
  cwd: string | null;
  parent: string | null;
}

/** One model call's usage from a step's metadata blob; null when it made none. */
export function decodeStepUsage(metadata: Buffer): StepUsage | null {
  const step = Message.parse(metadata);
  const usage = step?.msg(9);
  if (!step || !usage) return null;
  const input = usage.int(2) ?? 0;
  const output = usage.int(3) ?? 0;
  const cacheWrite = usage.int(4) ?? 0;
  const cacheRead = usage.int(5) ?? 0;
  if (input + output + cacheWrite + cacheRead === 0) return null;
  return {
    model_enum: usage.int(1) ?? step.int(11),
    input_tokens: input,
    output_tokens: output,
    thinking_tokens: Math.min(usage.int(9) ?? 0, output),
    cache_read_tokens: cacheRead,
    cache_write_tokens: cacheWrite,
    response_id: usage.str(11) || usage.str(7) || null,
    ts: timestamp(step.msg(8)) ?? timestamp(step.msg(7)) ?? timestamp(step.msg(1)),
  };
}

export function scan(opts: AntigravityOpts = {}): ScanSummary {
  const root = opts.root ?? config.antigravityRoot();
  const full = opts.full ?? false;
  const files = listConversations(root);

  return withStore((db) => {
    const global = loadModels(db, "models");
    const read: Conversation[] = [];
    for (const file of files) {
      const stamp = fileStamp(file);
      if (stamp === null || (!full && getOffset(db, SOURCE, file) === stamp)) continue;
      const conv = readConversation(db, file, stamp, full);
      if (conv === null) continue;
      for (const [k, v] of Object.entries(conv.models)) if (v.model) global[k] = v;
      read.push(conv);
    }

    let count = 0;
    const index = read.length > 0 ? readSummaries(root) : new Map<string, SummaryEntry>();
    for (const conv of read) {
      count += insertUsageEvents(db, toRows(db, conv, index, global, full));
      putOffset(db, SOURCE, conv.file, conv.stamp);
    }
    if (read.length > 0) putOffset(db, SOURCE, "models", JSON.stringify(global));
    stampScan(db, SOURCE);
    return { source: SOURCE, count, files: files.length, scanned_files: read.length };
  }, opts.storePath);
}

export function listConversations(root: string): string[] {
  const dir = path.join(root, "conversations");
  try {
    return fs
      .readdirSync(dir)
      .filter((name) => CONVERSATION_FILE.test(name))
      .sort()
      .map((name) => path.join(dir, name));
  } catch {
    return [];
  }
}

/**
 * Size and mtime of the database and its WAL: either changes on a write. An
 * empty WAL holds nothing, so its mtime is ignored — a read-only open may
 * create one, and that must not read as a change.
 */
function fileStamp(file: string): string | null {
  let db: fs.BigIntStats;
  try {
    db = fs.statSync(file, { bigint: true });
  } catch {
    return null;
  }
  let wal: fs.BigIntStats | null = null;
  try {
    wal = fs.statSync(`${file}-wal`, { bigint: true });
  } catch {
    wal = null;
  }
  const walSize = wal?.size ?? BigInt(0);
  const walTime = wal && walSize > BigInt(0) ? wal.mtimeNs : BigInt(0);
  return [db.size, db.mtimeNs, walSize, walTime].join(":");
}

function readConversation(
  store: Database.Database,
  file: string,
  stamp: string,
  full: boolean,
): Conversation | null {
  let conv: Database.Database;
  try {
    conv = openReadonly(file);
  } catch {
    return null;
  }
  try {
    const cascade = conv.prepare("SELECT cascade_id FROM trajectory_meta LIMIT 1").get() as
      | { cascade_id: string | null }
      | undefined;
    const id = cascade?.cascade_id || path.basename(file, ".db");

    const calls: Conversation["calls"] = [];
    for (const row of conv
      .prepare("SELECT idx, metadata FROM steps WHERE metadata IS NOT NULL ORDER BY idx")
      .iterate() as Iterable<{ idx: number; metadata: Buffer }>) {
      const usage = decodeStepUsage(row.metadata);
      if (usage) calls.push({ idx: row.idx, usage });
    }

    const blob = conv.prepare("SELECT data FROM trajectory_metadata_blob LIMIT 1").get() as
      | { data: Buffer | null }
      | undefined;
    const cwd = uriPath(Message.parse(blob?.data)?.msg(1)?.str(1) ?? null);

    const models = conversationModels(store, conv, id, calls, full);
    return { id, file, stamp, cwd, calls, models };
  } catch {
    return null;
  } finally {
    conv.close();
  }
}

/**
 * The conversation's enum → model map, extended from its generation records
 * only when a call names an enum the map does not have yet.
 */
function conversationModels(
  store: Database.Database,
  conv: Database.Database,
  id: string,
  calls: Conversation["calls"],
  full: boolean,
): ModelMap {
  const key = `gen:${id}`;
  const saved = full ? null : parseJson<{ cursor?: number; models?: ModelMap }>(getOffset(store, SOURCE, key));
  const models: ModelMap = { ...(saved?.models ?? {}) };
  let cursor = typeof saved?.cursor === "number" ? saved.cursor : -1;

  const missing = new Set(
    calls
      .map((c) => c.usage.model_enum)
      .filter((e): e is number => e !== null && !models[String(e)]?.model),
  );
  if (missing.size === 0) return models;

  const labels = new Map<string, string>();
  for (const row of conv
    .prepare("SELECT idx, data FROM gen_metadata WHERE idx > ? ORDER BY idx")
    .iterate(cursor) as Iterable<{ idx: number; data: Buffer | null }>) {
    cursor = row.idx;
    const gen = Message.parse(row.data);
    const call = gen?.msg(1);
    const enumValue = call?.int(3) ?? call?.msg(4)?.int(1);
    if (!gen || !call || enumValue == null) continue;
    const k = String(enumValue);
    const label = call.str(21);
    if (label) labels.set(k, label);
    const model = call.str(19);
    if (!model || models[k]?.model) continue;
    models[k] = { model, effort: effortOf(model, label ?? labels.get(k) ?? null, gen.msg(3)?.str(28) ?? null) };
    missing.delete(enumValue);
    if (missing.size === 0) break;
  }
  putOffset(store, SOURCE, key, JSON.stringify({ cursor, models }));
  return models;
}

/** `Gemini 4 Neon (XHigh)` → xhigh; else a requested `<model>-<effort>` id. */
function effortOf(model: string, label: string | null, requested: string | null): string | null {
  const fromLabel = label?.match(EFFORT_LABEL)?.[1];
  if (fromLabel) return fromLabel.toLowerCase();
  if (requested?.startsWith(model)) {
    const fromId = requested.slice(model.length).match(EFFORT_SUFFIX)?.[1];
    if (fromId) return fromId.toLowerCase();
  }
  return null;
}

function toRows(
  db: Database.Database,
  conv: Conversation,
  index: Map<string, SummaryEntry>,
  global: ModelMap,
  full: boolean,
): UsageEventRow[] {
  const session = rootConversation(conv.id, index);
  const cwd = index.get(conv.id)?.cwd ?? conv.cwd ?? index.get(session)?.cwd ?? null;
  const attr = classify(cwd, SOURCE, session);
  const sessionTags = getSessionTags(db, attr.source, session);
  const stored = db.prepare("SELECT model FROM usage_events WHERE dedup_key = ?");

  const rows: UsageEventRow[] = [];
  for (const { idx, usage } of conv.calls) {
    const name = usage.model_enum === null ? null : (conv.models[String(usage.model_enum)] ?? global[String(usage.model_enum)] ?? null);
    const dedup = usage.response_id ? `${SOURCE}:${usage.response_id}` : `${SOURCE}:${conv.id}:${idx}`;
    if (!full) {
      // Already stored: skip, unless this pass can name a model it lacked.
      const prior = stored.get(dedup) as { model: string | null } | undefined;
      if (prior && (prior.model !== null || !name?.model)) continue;
    }
    const row: UsageEventRow = {
      ts: usage.ts,
      source: attr.source,
      lane: attr.lane,
      agent: AGENT,
      model: name?.model ?? null,
      session_id: session,
      project: attr.project,
      input_tokens: usage.input_tokens,
      // Visible output only; thinking is its own column (see header).
      output_tokens: usage.output_tokens - usage.thinking_tokens,
      cache_read_tokens: usage.cache_read_tokens,
      cache_write_tokens: usage.cache_write_tokens,
      reasoning_tokens: usage.thinking_tokens,
      requested_effort: name?.effort ?? null,
      cost_usd_reported: null,
      work_ref: attr.work_ref,
      raw_ref: `${conv.file}#step=${idx}`,
      cwd,
      dedup_key: dedup,
    };
    row.tags = resolveTags(
      { source: row.source, session_id: row.session_id, cwd: row.cwd, model: row.model, project: row.project },
      sessionTags,
    );
    rows.push(row);
  }
  return rows;
}

/** The conversation a subagent chain started from. */
function rootConversation(id: string, index: Map<string, SummaryEntry>): string {
  let current = id;
  for (let i = 0; i < MAX_NESTING; i += 1) {
    const parent = index.get(current)?.parent;
    if (!parent || parent === current) break;
    current = parent;
  }
  return current;
}

/** conversation_summaries.db: each conversation's workspace and parent. */
function readSummaries(root: string): Map<string, SummaryEntry> {
  const out = new Map<string, SummaryEntry>();
  let db: Database.Database;
  try {
    db = openReadonly(path.join(root, "conversation_summaries.db"));
  } catch {
    return out;
  }
  try {
    const rows = db
      .prepare("SELECT conversation_id, workspace_uris, parent_conversation_id FROM conversation_summaries")
      .all() as { conversation_id: string; workspace_uris: string | null; parent_conversation_id: string | null }[];
    for (const r of rows) {
      const uris = parseJson<unknown>(r.workspace_uris);
      const first = Array.isArray(uris) && typeof uris[0] === "string" ? uris[0] : null;
      out.set(r.conversation_id, { cwd: uriPath(first), parent: r.parent_conversation_id || null });
    }
  } catch {
    // An unreadable index only costs the workspace fallback.
  } finally {
    db.close();
  }
  return out;
}

function uriPath(uri: string | null): string | null {
  if (!uri) return null;
  if (uri.startsWith("/")) return uri;
  try {
    return uri.startsWith("file:") ? fileURLToPath(uri) : null;
  } catch {
    return null;
  }
}

function loadModels(db: Database.Database, key: string): ModelMap {
  return parseJson<ModelMap>(getOffset(db, SOURCE, key)) ?? {};
}

function parseJson<T>(raw: string | null): T | null {
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}
