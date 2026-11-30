import type Database from "better-sqlite3";
import { config, openWritable } from "./db";
import { migrateDeliveries } from "./deliveries/schema";
import { migrateBackfill } from "./deliveries/backfill-schema";

/**
 * Blackbox's OWN canonical database (`~/.blackbox/blackbox.db`, WAL).
 *
 * Schema began byte-compatible with the Elixir reference implementation
 * (branch `elixir-reference`): same tables, same `PRAGMA user_version`
 * migration ladder, so the store carried over between the two
 * implementations with zero data migration. v4+ are TS-only.
 *
 * Tables: usage_events, work_units, model_rates, ingest_offsets,
 * usage_event_tags / session_tags / work_unit_tags (v2), session_behavior
 * (v3), repo_events (v6), the agent-loop observation ledger/read models
 * (v11), agent_events (v12), and the OTLP transport receipt ledger (v13).
 */

export const SCHEMA_VERSION = 15;

const DDL = [
  `CREATE TABLE IF NOT EXISTS usage_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT,
    source TEXT,
    lane TEXT,
    agent TEXT,
    model TEXT,
    session_id TEXT,
    project TEXT,
    input_tokens INTEGER DEFAULT 0,
    output_tokens INTEGER DEFAULT 0,
    cache_read_tokens INTEGER DEFAULT 0,
    cache_write_tokens INTEGER DEFAULT 0,
    cache_write_1h_tokens INTEGER DEFAULT 0,
    reasoning_tokens INTEGER DEFAULT 0,
    cost_usd_reported REAL,
    work_ref TEXT,
    raw_ref TEXT,
    dedup_key TEXT UNIQUE
  )`,
  `CREATE INDEX IF NOT EXISTS idx_usage_events_ts ON usage_events(ts)`,
  `CREATE INDEX IF NOT EXISTS idx_usage_events_source_lane ON usage_events(source, lane)`,
  `CREATE INDEX IF NOT EXISTS idx_usage_events_model ON usage_events(model)`,
  `CREATE TABLE IF NOT EXISTS work_units (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source TEXT,
    project TEXT,
    ref TEXT,
    title TEXT,
    points REAL,
    points_method TEXT CHECK (points_method IN ('explicit','label','estimated','constant','none')),
    started_at TEXT,
    delivered_at TEXT,
    diff_stats_json TEXT,
    UNIQUE(source, ref)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_work_units_delivered_at ON work_units(delivered_at)`,
  `CREATE TABLE IF NOT EXISTS model_rates (
    model TEXT NOT NULL,
    input_per_m REAL,
    output_per_m REAL,
    cache_read_per_m REAL,
    cache_write_per_m REAL,
    cache_write_1h_per_m REAL,
    effective_date TEXT NOT NULL DEFAULT '1970-01-01',
    source TEXT,
    PRIMARY KEY (model, effective_date)
  )`,
  `CREATE TABLE IF NOT EXISTS ingest_offsets (
    source TEXT,
    cursor_key TEXT,
    cursor_value TEXT,
    PRIMARY KEY (source, cursor_key)
  )`,
];

const V2_DDL = [
  `CREATE TABLE IF NOT EXISTS usage_event_tags (
    event_id INTEGER,
    tag TEXT,
    PRIMARY KEY (event_id, tag)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_usage_event_tags_tag ON usage_event_tags(tag, event_id)`,
  `CREATE TABLE IF NOT EXISTS session_tags (
    source TEXT,
    session_id TEXT,
    tags_json TEXT,
    registered_at TEXT,
    PRIMARY KEY (source, session_id)
  )`,
  `CREATE TABLE IF NOT EXISTS work_unit_tags (
    work_unit_id INTEGER,
    tag TEXT,
    PRIMARY KEY (work_unit_id, tag)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_work_unit_tags_tag ON work_unit_tags(tag, work_unit_id)`,
];

// One row per transcript FILE (v8): a Claude session's agent-*.jsonl
// subagent files share the parent sessionId and usually the same first
// model — a (source, session_id, model) key made them REPLACE each other,
// silently destroying every file's counts but the last-scanned one.
const V3_DDL = [
  `CREATE TABLE IF NOT EXISTS session_behavior (
    source TEXT NOT NULL,
    session_id TEXT NOT NULL,
    model TEXT NOT NULL,
    session_at TEXT,
    turns INTEGER DEFAULT 0,
    tool_calls INTEGER DEFAULT 0,
    edits_total INTEGER DEFAULT 0,
    edits_wo_read INTEGER DEFAULT 0,
    writes_new INTEGER DEFAULT 0,
    file TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (source, session_id, model, file)
  )`,
];

export interface UsageEventRow {
  ts?: string | null;
  source?: string | null;
  lane?: string | null;
  agent?: string | null;
  model?: string | null;
  session_id?: string | null;
  project?: string | null;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  /** TOTAL cache-creation tokens across both TTLs. */
  cache_write_tokens?: number;
  /** The 1-hour-TTL slice of cache_write_tokens (Anthropic bills it higher). */
  cache_write_1h_tokens?: number;
  reasoning_tokens?: number;
  cost_usd_reported?: number | null;
  work_ref?: string | null;
  raw_ref?: string | null;
  cwd?: string | null;
  thinking_chars?: number | null;
  thinking_turns?: number | null;
  requested_effort?: string | null;
  dedup_key: string;
  tags?: string[] | null;
}

export interface SessionBehaviorRow {
  source: string;
  session_id: string;
  model: string;
  /** The session's FIRST turn — the point counts are bucketed by. */
  session_at?: string | null;
  turns?: number;
  tool_calls?: number;
  edits_total?: number;
  edits_wo_read?: number;
  /** Writes that created a NEW file — not cold edits (nothing to read). */
  writes_new?: number;
  file?: string | null;
}

export interface WorkUnitRow {
  source?: string | null;
  project?: string | null;
  ref?: string | null;
  title?: string | null;
  points?: number | null;
  points_method?:
    "explicit" | "label" | "estimated" | "constant" | "none" | null;
  started_at?: string | null;
  delivered_at?: string | null;
  diff_stats_json?: string | object | null;
  task_type?: string | null;
  rework_ref?: string | null;
  judged_json?: string | null;
  tags?: string[] | null;
}

export function storePath(): string {
  return config.storeDbPath();
}

function columnExists(
  db: Database.Database,
  table: string,
  col: string,
): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as {
    name: string;
  }[];
  return rows.some((r) => r.name === col);
}

export function schemaVersion(db: Database.Database): number {
  const v = db.pragma("user_version", { simple: true });
  return typeof v === "number" ? v : 0;
}

/**
 * Apply base DDL + pending migrations, stamp user_version (idempotent).
 *
 * Migrations are verified by MARKER OBJECTS, not just the version stamp: a
 * live-reloading dev server once raced a source edit and stamped
 * user_version=3 without the v3 DDL. Both migrations are fully idempotent,
 * so re-running them when their marker is missing is always safe.
 */
export function ensureSchema(db: Database.Database): void {
  for (const stmt of DDL) db.exec(stmt);
  const v = schemaVersion(db);
  if (v < 2 || !columnExists(db, "usage_events", "cwd")) migrateV2(db);
  if (v < 3 || !columnExists(db, "usage_events", "thinking_chars"))
    migrateV3(db);
  if (v < 4 || !columnExists(db, "work_units", "task_type")) migrateV4(db);
  if (v < 5 || staleMethodCheck(db)) migrateV5(db);
  if (v < 6 || !tableExists(db, "repo_events")) migrateV6(db);
  if (v < 7 || !columnExists(db, "model_rates", "cache_write_1h_per_m"))
    migrateV7(db);
  if (v < 8 || !columnExists(db, "session_behavior", "writes_new"))
    migrateV8(db);
  if (v < 9 || v9Pending(db)) migrateV9(db);
  if (v < 10 || v10Pending(db)) migrateV10(db);
  if (
    v < 11 ||
    !tableExists(db, "agent_loop_observations") ||
    !columnExists(db, "agent_loop_decisions", "billing_mode") ||
    !triggerExists(db, "agent_loop_observations_no_update")
  )
    migrateV11(db);
  if (v < 12 || !tableExists(db, "agent_events")) migrateV12(db);
  if (
    v < 13 ||
    !tableExists(db, "agent_loop_transport_receipts") ||
    !tableExists(db, "agent_loop_transport_records") ||
    !tableExists(db, "agent_loop_quarantine") ||
    !tableExists(db, "agent_loop_transport_health") ||
    !tableExists(db, "agent_loop_event_health") ||
    !tableExists(db, "agent_loop_projection_health") ||
    !columnExists(db, "agent_loop_tasks", "route_event_id") ||
    !triggerExists(db, "agent_loop_transport_records_protect_non_trace")
  )
    migrateV13(db);
  if (v < 14 || !tableExists(db, "delivery_jobs") || !triggerExists(db, "delivery_assessments_no_update"))
    migrateDeliveries(db);
  if (v < 15 || !tableExists(db, "delivery_backfill_jobs")) migrateBackfill(db);
  if (v < SCHEMA_VERSION) db.pragma(`user_version = ${SCHEMA_VERSION}`);
}

function tableExists(db: Database.Database, table: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table);
  return row !== undefined;
}

function triggerExists(db: Database.Database, trigger: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = ?")
    .get(trigger);
  return row !== undefined;
}

// v6: dated per-repo config events derived from git history (first use:
// agent-rules promotion commits), so quality views can mark when a repo's
// guidance changed. Rows are derived facts — a --full rescan rebuilds them.
const V6_DDL = [
  `CREATE TABLE IF NOT EXISTS repo_events (
    repo TEXT NOT NULL,
    kind TEXT NOT NULL,
    ref TEXT NOT NULL,
    at TEXT NOT NULL,
    PRIMARY KEY (kind, ref)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_repo_events_repo ON repo_events(repo, at)`,
];

function migrateV6(db: Database.Database): void {
  for (const stmt of V6_DDL) db.exec(stmt);
}

// v12: agent LIFECYCLE events pushed by harness hooks (hooks/blackbox_hook.py).
//
// Everything else in this store is reconstructed after the fact — transcripts
// replayed, git history walked, pipeline gates read. This table is the only
// one written from ground truth AS IT HAPPENS: what the agent was doing, when,
// and whether the tool it ran succeeded.
//
// Deliberately raw and derived side by side. `event` and `tool` are exactly
// what the harness reported; `state` and `activity` are the emitter's
// classification. Analysis that disagrees with the classification can always
// re-derive from the raw columns without re-collecting.
const V12_DDL = [
  `CREATE TABLE IF NOT EXISTS agent_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    ms INTEGER,
    provider TEXT NOT NULL,
    session_id TEXT NOT NULL,
    agent_id TEXT NOT NULL DEFAULT 'main',
    event TEXT NOT NULL,
    tool TEXT,
    state TEXT,
    activity TEXT,
    success INTEGER,
    cwd TEXT,
    dedup_key TEXT UNIQUE
  )`,
  `CREATE INDEX IF NOT EXISTS idx_agent_events_ts ON agent_events(ts)`,
  `CREATE INDEX IF NOT EXISTS idx_agent_events_session
     ON agent_events(provider, session_id, ms)`,
];

function migrateV12(db: Database.Database): void {
  for (const stmt of V12_DDL) db.exec(stmt);
}

// v7: pricing becomes DATED and cache writes gain a TTL dimension.
//
//  * model_rates PK `model` → `(model, effective_date)`. A vendor price
//    change now appends a row instead of overwriting, so historical cost
//    stops silently repricing every time the rate table is refreshed.
//    SQLite cannot ALTER a primary key — rebuild. Pre-v7 rows may carry a
//    NULL effective_date; they collapse to the epoch so they stay the
//    "always in force" floor under any later dated row.
//  * `cache_write_1h_per_m` — Anthropic bills 1-hour prompt-cache writes at
//    2x input vs 1.25x for the 5-minute default.
//  * usage_events.cache_write_1h_tokens — the 1h slice of cache_write_tokens
//    (which stays the TOTAL, so existing queries are unaffected). Populated
//    by a `scan --full` re-derive from the transcripts.
const V7_DDL = [
  `CREATE TABLE IF NOT EXISTS model_rates_v7 (
    model TEXT NOT NULL,
    input_per_m REAL,
    output_per_m REAL,
    cache_read_per_m REAL,
    cache_write_per_m REAL,
    cache_write_1h_per_m REAL,
    effective_date TEXT NOT NULL DEFAULT '1970-01-01',
    source TEXT,
    PRIMARY KEY (model, effective_date)
  )`,
];

function migrateV7(db: Database.Database): void {
  if (!columnExists(db, "usage_events", "cache_write_1h_tokens")) {
    db.exec(
      "ALTER TABLE usage_events ADD COLUMN cache_write_1h_tokens INTEGER DEFAULT 0",
    );
  }
  if (columnExists(db, "model_rates", "cache_write_1h_per_m")) return;

  for (const stmt of V7_DDL) db.exec(stmt);
  db.exec(`
    INSERT OR REPLACE INTO model_rates_v7
      (model, input_per_m, output_per_m, cache_read_per_m, cache_write_per_m,
       cache_write_1h_per_m, effective_date, source)
    SELECT model, input_per_m, output_per_m, cache_read_per_m, cache_write_per_m,
           NULL, COALESCE(effective_date, '1970-01-01'), source
    FROM model_rates
  `);
  db.exec("DROP TABLE model_rates");
  db.exec("ALTER TABLE model_rates_v7 RENAME TO model_rates");
}

// v8: three repairs found by the metrics audit.
//  * session_behavior keyed per FILE (+ writes_new for file creations).
//    Derived data — rebuilt empty; clearing the behavior:* cursors makes the
//    next scan re-derive everything under the new key.
//  * Purge codex-agent rows for models also served through the LiteLLM
//    proxy: those sessions were ingested TWICE (cumulative codex rollups +
//    litellm's own per-request log). litellm's rows carry reported costs and
//    are authoritative; the codex scanner now skips proxied sessions, so
//    the duplicates cannot come back.
// Deliberately NO new indexes: the discipline/quality joins on session_id
// were measured against the live 1.3M-row store with and without one and came
// out identical (0.237s vs 0.236s) — SQLite already plans them as a grouped
// scan. A covering index over the aggregate columns bought 8% for 106MB.
// Neither earns its write cost.
function migrateV8(db: Database.Database): void {
  if (!columnExists(db, "session_behavior", "writes_new")) {
    db.exec("DROP TABLE IF EXISTS session_behavior");
    for (const stmt of V3_DDL) db.exec(stmt);
    db.exec("DELETE FROM ingest_offsets WHERE cursor_key LIKE 'behavior:%'");
  }
  if (tableExists(db, "usage_event_tags")) {
    db.exec(`
      DELETE FROM usage_event_tags WHERE event_id IN (
        SELECT id FROM usage_events WHERE agent = 'codex' AND model IN (
          SELECT DISTINCT model FROM usage_events WHERE agent = 'litellm'))
    `);
  }
  db.exec(`
    DELETE FROM usage_events WHERE agent = 'codex' AND model IN (
      SELECT DISTINCT model FROM usage_events WHERE agent = 'litellm')
  `);
}

// v9: re-derive everything whose STORED numbers are wrong, not just whose
// schema was.
//
//  * Codex rows were written with `output_tokens` still containing
//    `reasoning_output_tokens`, so reasoning was billed twice. v8's MAX()
//    conflict clause (which recovers streamed-partial usage) means a rescan
//    can no longer walk those values back down — a corrected row would lose
//    to the inflated one. The rollouts on disk are the source of truth, so
//    the rows and their session cursors go and the next scan rebuilds them
//    with reasoning subtracted, per-snapshot timestamps, and proxied sessions
//    skipped.
//  * `behavior:*` cursors are cleared again: v8 rebuilt session_behavior
//    BEFORE writes_new was populated, so every file was already stamped and
//    the new file-creation logic would never have run.
//
// Both are derived data. Nothing here is recoverable only from the database.
/**
 * v9 is guarded by MARKERS, not just the version stamp — a live-reloading dev
 * server stamped 9 while running an earlier build of this migration, leaving
 * the rename unapplied. The codex purge has no schema marker of its own, so it
 * records a sentinel cursor; without one it would re-purge on every open.
 */
const V9_SENTINEL = "v9_codex_rederive";

function v9Pending(db: Database.Database): boolean {
  if (!tableExists(db, "session_behavior")) return true;
  if (!columnExists(db, "session_behavior", "session_at")) return true;
  return getOffset(db, "_migrations", V9_SENTINEL) === null;
}

function migrateV9(db: Database.Database): void {
  if (tableExists(db, "usage_event_tags")) {
    db.exec(
      `DELETE FROM usage_event_tags WHERE event_id IN
         (SELECT id FROM usage_events WHERE agent = 'codex')`,
    );
  }
  db.exec("DELETE FROM usage_events WHERE agent = 'codex'");
  // Session cursors only — the last_scan_at stamp is coverage metadata.
  db.exec("DELETE FROM ingest_offsets WHERE source = 'codex' AND cursor_key != 'last_scan_at'");
  db.exec("DELETE FROM ingest_offsets WHERE cursor_key LIKE 'behavior:%'");
  // Recreate rather than DELETE: a store migrated by an intermediate build
  // carries the pre-rename `last_ts` column, and v8's guard (writes_new
  // exists) will not fire again to fix it. The table is derived data, so
  // rebuilding it from the current DDL is always safe and always correct.
  db.exec("DROP TABLE IF EXISTS session_behavior");
  for (const stmt of V3_DDL) db.exec(stmt);
  putOffset(db, "_migrations", V9_SENTINEL, new Date().toISOString());
}

// v10: re-derive session_behavior under tool_result ground truth.
//
// Until now the behavior pass read only the assistant's INTENT — the tool_use
// blocks — and inferred outcomes from them. Two things were therefore wrong in
// every stored row: a Write to a path the session never read was assumed to be
// a file creation (measured wrong ~2.7% of the time — pipeline scaffolding
// overwrites plan.md without reading it), and calls the harness rejected or
// that errored were counted as edits that never happened. The transcripts
// carry the harness's own answer; the pass now reads it.
//
// Counts cannot be patched in place, so the derived table and its file cursors
// go and the next scan rebuilds them. Usage cursors are untouched — only the
// behavior pass re-runs.
const V10_SENTINEL = "v10_behavior_rederive";

function v10Pending(db: Database.Database): boolean {
  return getOffset(db, "_migrations", V10_SENTINEL) === null;
}

function migrateV10(db: Database.Database): void {
  db.exec("DELETE FROM ingest_offsets WHERE cursor_key LIKE 'behavior:%'");
  db.exec("DELETE FROM session_behavior");
  putOffset(db, "_migrations", V10_SENTINEL, new Date().toISOString());
}

// v11: Agent Loop Telemetry Contract v1.
//
// The observation ledger is immutable: an event_id is inserted once and its
// complete envelope is retained. The tables beside it are disposable read
// models rebuilt deterministically from that ledger; no producer depends on
// Blackbox's private schema and Blackbox never has to write another service's
// database to learn from its runs.
const V11_DDL = [
  `CREATE TABLE IF NOT EXISTS agent_loop_observations (
    event_id TEXT PRIMARY KEY,
    schema_version TEXT NOT NULL,
    event_name TEXT NOT NULL,
    occurred_at TEXT NOT NULL,
    producer_name TEXT NOT NULL,
    producer_version TEXT NOT NULL,
    producer_environment TEXT NOT NULL,
    loop_name TEXT NOT NULL,
    loop_version TEXT NOT NULL,
    task_id TEXT NOT NULL,
    episode_id TEXT NOT NULL,
    attempt_id TEXT,
    run_id TEXT,
    stage TEXT,
    trace_id TEXT,
    span_id TEXT,
    attributes_json TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    envelope_json TEXT NOT NULL,
    content_sha256 TEXT NOT NULL,
    received_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_agent_loop_observations_time
     ON agent_loop_observations(occurred_at, event_id)`,
  `CREATE INDEX IF NOT EXISTS idx_agent_loop_observations_task
     ON agent_loop_observations(task_id, episode_id, occurred_at)`,
  `CREATE INDEX IF NOT EXISTS idx_agent_loop_observations_name
     ON agent_loop_observations(event_name, occurred_at)`,
  `CREATE TRIGGER IF NOT EXISTS agent_loop_observations_no_update
     BEFORE UPDATE ON agent_loop_observations
     BEGIN SELECT RAISE(ABORT, 'agent_loop_observations is immutable'); END`,
  `CREATE TRIGGER IF NOT EXISTS agent_loop_observations_no_delete
     BEFORE DELETE ON agent_loop_observations
     BEGIN SELECT RAISE(ABORT, 'agent_loop_observations is immutable'); END`,
  `CREATE TABLE IF NOT EXISTS agent_loop_tasks (
    task_id TEXT NOT NULL,
    episode_id TEXT NOT NULL,
    admitted_event_id TEXT,
    occurred_at TEXT,
    producer_name TEXT,
    loop_name TEXT,
    loop_version TEXT,
    repo TEXT,
    task_type TEXT,
    attributes_json TEXT NOT NULL DEFAULT '{}',
    payload_json TEXT NOT NULL DEFAULT '{}',
    PRIMARY KEY (task_id, episode_id)
  )`,
  `CREATE TABLE IF NOT EXISTS agent_loop_decisions (
    event_id TEXT PRIMARY KEY,
    occurred_at TEXT NOT NULL,
    task_id TEXT NOT NULL,
    episode_id TEXT NOT NULL,
    attempt_id TEXT,
    stage TEXT,
    trace_id TEXT,
    span_id TEXT,
    arm_id TEXT NOT NULL,
    model TEXT NOT NULL,
    provider TEXT,
    effort TEXT,
    agent TEXT,
    runtime TEXT,
    scaffold_version TEXT,
    prompt_profile_version TEXT,
    tool_profile_version TEXT,
    policy_name TEXT,
    policy_version TEXT,
    billing_plan_id TEXT,
    billing_mode TEXT,
    selection_probability REAL,
    candidates_json TEXT NOT NULL DEFAULT '[]',
    budgets_json TEXT NOT NULL DEFAULT '{}',
    payload_json TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_agent_loop_decisions_task
     ON agent_loop_decisions(task_id, episode_id, occurred_at)`,
  `CREATE INDEX IF NOT EXISTS idx_agent_loop_decisions_arm
     ON agent_loop_decisions(arm_id, occurred_at)`,
  `CREATE TABLE IF NOT EXISTS agent_loop_runs (
    run_id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    episode_id TEXT NOT NULL,
    attempt_id TEXT,
    stage TEXT,
    trace_id TEXT,
    span_id TEXT,
    started_event_id TEXT,
    completed_event_id TEXT,
    started_at TEXT,
    completed_at TEXT,
    status TEXT,
    arm_id TEXT,
    model TEXT,
    provider TEXT,
    effort TEXT,
    agent TEXT,
    runtime TEXT,
    scaffold_version TEXT,
    prompt_profile_version TEXT,
    tool_profile_version TEXT,
    policy_version TEXT,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_1h_tokens INTEGER NOT NULL DEFAULT 0,
    reasoning_tokens INTEGER NOT NULL DEFAULT 0,
    tool_calls INTEGER NOT NULL DEFAULT 0,
    charged_usd REAL NOT NULL DEFAULT 0,
    marginal_usd REAL NOT NULL DEFAULT 0,
    api_equivalent_usd REAL NOT NULL DEFAULT 0,
    currency TEXT,
    billing_plan_id TEXT,
    billing_mode TEXT,
    price_book_version TEXT,
    duration_ms INTEGER,
    error TEXT,
    payload_json TEXT NOT NULL DEFAULT '{}'
  )`,
  `CREATE INDEX IF NOT EXISTS idx_agent_loop_runs_task
     ON agent_loop_runs(task_id, episode_id, completed_at)`,
  `CREATE INDEX IF NOT EXISTS idx_agent_loop_runs_arm
     ON agent_loop_runs(arm_id, completed_at)`,
  `CREATE TABLE IF NOT EXISTS agent_loop_evaluations (
    event_id TEXT PRIMARY KEY,
    occurred_at TEXT NOT NULL,
    task_id TEXT NOT NULL,
    episode_id TEXT NOT NULL,
    attempt_id TEXT,
    run_id TEXT,
    stage TEXT,
    verdict TEXT NOT NULL,
    score REAL,
    evaluator_name TEXT,
    evaluator_version TEXT,
    metrics_json TEXT NOT NULL DEFAULT '{}',
    payload_json TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_agent_loop_evaluations_run
     ON agent_loop_evaluations(run_id, occurred_at)`,
  `CREATE INDEX IF NOT EXISTS idx_agent_loop_evaluations_task
     ON agent_loop_evaluations(task_id, episode_id, occurred_at)`,
  `CREATE TABLE IF NOT EXISTS agent_loop_outcomes (
    task_id TEXT NOT NULL,
    episode_id TEXT NOT NULL,
    completion_event_id TEXT,
    quality_event_id TEXT,
    run_id TEXT,
    status TEXT,
    success INTEGER,
    delivered_ref TEXT,
    merge_sha TEXT,
    completed_at TEXT,
    quality_updated_at TEXT,
    quality_json TEXT NOT NULL DEFAULT '{}',
    payload_json TEXT NOT NULL DEFAULT '{}',
    PRIMARY KEY (task_id, episode_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_agent_loop_outcomes_completed
     ON agent_loop_outcomes(completed_at, success)`,
];

function migrateV11(db: Database.Database): void {
  for (const stmt of V11_DDL) db.exec(stmt);
  if (!columnExists(db, "agent_loop_decisions", "billing_plan_id")) {
    db.exec("ALTER TABLE agent_loop_decisions ADD COLUMN billing_plan_id TEXT");
  }
  if (!columnExists(db, "agent_loop_decisions", "billing_mode")) {
    db.exec("ALTER TABLE agent_loop_decisions ADD COLUMN billing_mode TEXT");
  }
}

// v13: transport-neutral OTLP receipt ledger and its small, rebuildable health
// read model. Canonical agent-loop observations remain in the immutable v11
// ledger. These tables retain enough wire provenance to audit collectors,
// replays, opaque provider/model/runtime values, and quarantined records
// without coupling the economics query to any producer database.
const V13_DDL = [
  `CREATE TABLE IF NOT EXISTS agent_loop_transport_receipts (
    receipt_id TEXT PRIMARY KEY,
    signal TEXT NOT NULL CHECK (signal IN ('logs','traces','observations')),
    transport TEXT NOT NULL,
    content_type TEXT NOT NULL,
    content_encoding TEXT,
    received_at TEXT NOT NULL,
    payload_bytes INTEGER NOT NULL DEFAULT 0,
    records_received INTEGER NOT NULL DEFAULT 0,
    canonical_accepted INTEGER NOT NULL DEFAULT 0,
    duplicates INTEGER NOT NULL DEFAULT 0,
    opaque_records INTEGER NOT NULL DEFAULT 0,
    quarantined_records INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS idx_agent_loop_transport_receipts_time
     ON agent_loop_transport_receipts(received_at DESC, receipt_id)`,
  `CREATE INDEX IF NOT EXISTS idx_agent_loop_transport_receipts_transport
     ON agent_loop_transport_receipts(transport, signal, received_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_agent_loop_transport_receipts_retention
     ON agent_loop_transport_receipts(signal, received_at, receipt_id)`,
  `CREATE TRIGGER IF NOT EXISTS agent_loop_transport_receipts_no_update
     BEFORE UPDATE ON agent_loop_transport_receipts
     BEGIN SELECT RAISE(ABORT, 'agent_loop_transport_receipts is immutable'); END`,
  `CREATE TRIGGER IF NOT EXISTS agent_loop_transport_receipts_protect_non_trace
     BEFORE DELETE ON agent_loop_transport_receipts WHEN OLD.signal != 'traces'
     BEGIN SELECT RAISE(ABORT, 'non-trace transport receipts are immutable'); END`,
  `CREATE TABLE IF NOT EXISTS agent_loop_transport_records (
    receipt_id TEXT NOT NULL,
    record_index INTEGER NOT NULL,
    signal TEXT NOT NULL,
    transport TEXT NOT NULL,
    observed_at TEXT,
    trace_id TEXT,
    span_id TEXT,
    service_name TEXT,
    service_instance_id TEXT,
    gateway_name TEXT,
    gateway_version TEXT,
    gateway_instance TEXT,
    collector_name TEXT,
    semconv_version TEXT,
    provider TEXT,
    model TEXT,
    runtime TEXT,
    arm_id TEXT,
    effort TEXT,
    agent TEXT,
    replay_cursor TEXT,
    replay_lag_events INTEGER,
    outbox_pending INTEGER,
    outbox_oldest_age_ms INTEGER,
    quarantine_pending INTEGER,
    event_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('accepted','duplicate','opaque','quarantined')),
    attributes_json TEXT NOT NULL DEFAULT '{}',
    body_json TEXT,
    error_code TEXT,
    error_message TEXT,
    PRIMARY KEY (receipt_id, record_index),
    FOREIGN KEY (receipt_id) REFERENCES agent_loop_transport_receipts(receipt_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_agent_loop_transport_records_event
     ON agent_loop_transport_records(event_id, transport)`,
  `CREATE INDEX IF NOT EXISTS idx_agent_loop_transport_records_identity
     ON agent_loop_transport_records(provider, model, runtime, observed_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_agent_loop_transport_records_source
     ON agent_loop_transport_records(transport, gateway_name, collector_name, observed_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_agent_loop_transport_records_status
     ON agent_loop_transport_records(status, observed_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_agent_loop_transport_records_retention
     ON agent_loop_transport_records(signal, observed_at, receipt_id)`,
  `CREATE TRIGGER IF NOT EXISTS agent_loop_transport_records_no_update
     BEFORE UPDATE ON agent_loop_transport_records
     BEGIN SELECT RAISE(ABORT, 'agent_loop_transport_records is immutable'); END`,
  `CREATE TRIGGER IF NOT EXISTS agent_loop_transport_records_protect_non_trace
     BEFORE DELETE ON agent_loop_transport_records WHEN OLD.signal != 'traces'
     BEGIN SELECT RAISE(ABORT, 'non-trace transport records are immutable'); END`,
  `CREATE TABLE IF NOT EXISTS agent_loop_quarantine (
    receipt_id TEXT NOT NULL,
    record_index INTEGER NOT NULL,
    signal TEXT NOT NULL,
    event_id TEXT,
    code TEXT NOT NULL,
    message TEXT NOT NULL,
    raw_json TEXT,
    received_at TEXT NOT NULL,
    resolved_at TEXT,
    PRIMARY KEY (receipt_id, record_index),
    FOREIGN KEY (receipt_id) REFERENCES agent_loop_transport_receipts(receipt_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_agent_loop_quarantine_open
     ON agent_loop_quarantine(resolved_at, received_at DESC)`,
  `CREATE TABLE IF NOT EXISTS agent_loop_transport_health (
    source_key TEXT PRIMARY KEY,
    transport TEXT NOT NULL,
    signal TEXT NOT NULL,
    service_name TEXT,
    service_instance_id TEXT,
    gateway_name TEXT,
    gateway_version TEXT,
    gateway_instance TEXT,
    collector_name TEXT,
    semconv_version TEXT,
    provider TEXT,
    model TEXT,
    runtime TEXT,
    arm_id TEXT,
    effort TEXT,
    agent TEXT,
    latest_receipt_at TEXT NOT NULL,
    latest_observed_at TEXT,
    latest_replay_cursor TEXT,
    replay_lag_events INTEGER,
    outbox_pending INTEGER,
    outbox_oldest_age_ms INTEGER,
    quarantine_pending INTEGER,
    receipts INTEGER NOT NULL DEFAULT 0,
    records INTEGER NOT NULL DEFAULT 0,
    accepted INTEGER NOT NULL DEFAULT 0,
    duplicates INTEGER NOT NULL DEFAULT 0,
    opaque INTEGER NOT NULL DEFAULT 0,
    quarantined INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS idx_agent_loop_transport_health_latest
     ON agent_loop_transport_health(latest_receipt_at DESC)`,
  `CREATE TABLE IF NOT EXISTS agent_loop_event_health (
    event_name TEXT PRIMARY KEY,
    observations INTEGER NOT NULL,
    latest_occurred_at TEXT,
    latest_received_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS agent_loop_projection_health (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    runs_missing_arm_identity INTEGER NOT NULL DEFAULT 0,
    decisions_missing_propensity INTEGER NOT NULL DEFAULT 0,
    legacy_identity_decisions INTEGER NOT NULL DEFAULT 0,
    legacy_identity_runs INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_agent_loop_tasks_scope
     ON agent_loop_tasks(occurred_at, repo, task_type, loop_name, task_id, episode_id)`,
  `CREATE INDEX IF NOT EXISTS idx_agent_loop_decisions_scope
     ON agent_loop_decisions(provider, model, runtime, stage, occurred_at, task_id, episode_id)`,
  `CREATE INDEX IF NOT EXISTS idx_agent_loop_runs_scope
     ON agent_loop_runs(provider, model, runtime, stage, started_at, task_id, episode_id)`,
];

function migrateV13(db: Database.Database): void {
  for (const stmt of V13_DDL) db.exec(stmt);
  for (const col of [
    "route_event_id TEXT",
    "route_arm_id TEXT",
    "route_model TEXT",
    "route_provider TEXT",
    "route_runtime TEXT",
    "route_stage TEXT",
    "fallback_run_id TEXT",
    "fallback_arm_id TEXT",
    "fallback_model TEXT",
    "fallback_provider TEXT",
    "fallback_runtime TEXT",
    "fallback_stage TEXT",
  ]) {
    const name = col.split(" ")[0];
    if (!columnExists(db, "agent_loop_tasks", name)) {
      db.exec(`ALTER TABLE agent_loop_tasks ADD COLUMN ${col}`);
    }
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_agent_loop_tasks_repo_time
      ON agent_loop_tasks(repo, occurred_at, task_id, episode_id);
    CREATE INDEX IF NOT EXISTS idx_agent_loop_tasks_type_time
      ON agent_loop_tasks(task_type, occurred_at, task_id, episode_id);
    CREATE INDEX IF NOT EXISTS idx_agent_loop_tasks_loop_time
      ON agent_loop_tasks(loop_name, occurred_at, task_id, episode_id);
    CREATE INDEX IF NOT EXISTS idx_agent_loop_tasks_route_identity
      ON agent_loop_tasks(route_provider, route_model, route_runtime, route_stage, occurred_at);
    CREATE INDEX IF NOT EXISTS idx_agent_loop_tasks_fallback_identity
      ON agent_loop_tasks(fallback_provider, fallback_model, fallback_runtime, fallback_stage, occurred_at);
    UPDATE agent_loop_tasks AS t SET
      route_event_id = (
        SELECT d.event_id FROM agent_loop_decisions d
        WHERE d.task_id=t.task_id AND d.episode_id=t.episode_id
        ORDER BY d.occurred_at,d.event_id LIMIT 1),
      route_arm_id = (
        SELECT d.arm_id FROM agent_loop_decisions d
        WHERE d.task_id=t.task_id AND d.episode_id=t.episode_id
        ORDER BY d.occurred_at,d.event_id LIMIT 1),
      route_model = (
        SELECT d.model FROM agent_loop_decisions d
        WHERE d.task_id=t.task_id AND d.episode_id=t.episode_id
        ORDER BY d.occurred_at,d.event_id LIMIT 1),
      route_provider = (
        SELECT d.provider FROM agent_loop_decisions d
        WHERE d.task_id=t.task_id AND d.episode_id=t.episode_id
        ORDER BY d.occurred_at,d.event_id LIMIT 1),
      route_runtime = (
        SELECT d.runtime FROM agent_loop_decisions d
        WHERE d.task_id=t.task_id AND d.episode_id=t.episode_id
        ORDER BY d.occurred_at,d.event_id LIMIT 1),
      route_stage = (
        SELECT d.stage FROM agent_loop_decisions d
        WHERE d.task_id=t.task_id AND d.episode_id=t.episode_id
        ORDER BY d.occurred_at,d.event_id LIMIT 1),
      fallback_run_id = (
        SELECT r.run_id FROM agent_loop_runs r
        WHERE r.task_id=t.task_id AND r.episode_id=t.episode_id
        ORDER BY COALESCE(r.started_at,r.completed_at,''),r.run_id LIMIT 1),
      fallback_arm_id = (
        SELECT r.arm_id FROM agent_loop_runs r
        WHERE r.task_id=t.task_id AND r.episode_id=t.episode_id
        ORDER BY COALESCE(r.started_at,r.completed_at,''),r.run_id LIMIT 1),
      fallback_model = (
        SELECT r.model FROM agent_loop_runs r
        WHERE r.task_id=t.task_id AND r.episode_id=t.episode_id
        ORDER BY COALESCE(r.started_at,r.completed_at,''),r.run_id LIMIT 1),
      fallback_provider = (
        SELECT r.provider FROM agent_loop_runs r
        WHERE r.task_id=t.task_id AND r.episode_id=t.episode_id
        ORDER BY COALESCE(r.started_at,r.completed_at,''),r.run_id LIMIT 1),
      fallback_runtime = (
        SELECT r.runtime FROM agent_loop_runs r
        WHERE r.task_id=t.task_id AND r.episode_id=t.episode_id
        ORDER BY COALESCE(r.started_at,r.completed_at,''),r.run_id LIMIT 1),
      fallback_stage = (
        SELECT r.stage FROM agent_loop_runs r
        WHERE r.task_id=t.task_id AND r.episode_id=t.episode_id
        ORDER BY COALESCE(r.started_at,r.completed_at,''),r.run_id LIMIT 1);
  `);
  db.exec(`
    DELETE FROM agent_loop_event_health;
    INSERT INTO agent_loop_event_health
      (event_name, observations, latest_occurred_at, latest_received_at)
    SELECT event_name, COUNT(*), MAX(occurred_at), MAX(received_at)
    FROM agent_loop_observations GROUP BY event_name;
    INSERT OR REPLACE INTO agent_loop_projection_health
      (singleton, runs_missing_arm_identity, decisions_missing_propensity,
       legacy_identity_decisions, legacy_identity_runs, updated_at)
    SELECT 1,
      (SELECT COUNT(*) FROM agent_loop_runs
       WHERE arm_id IS NULL OR model IS NULL OR TRIM(arm_id) = '' OR TRIM(model) = ''),
      (SELECT COUNT(*) FROM agent_loop_decisions WHERE selection_probability IS NULL),
      (SELECT COUNT(*) FROM agent_loop_decisions
       WHERE LOWER(TRIM(arm_id)) IN ('', 'nil', 'null', 'unknown')
          OR LOWER(TRIM(model)) IN ('', 'nil', 'null', 'unknown')),
      (SELECT COUNT(*) FROM agent_loop_runs
       WHERE arm_id IS NULL OR model IS NULL
          OR LOWER(TRIM(COALESCE(arm_id, ''))) IN ('', 'nil', 'null', 'unknown')
          OR LOWER(TRIM(COALESCE(model, ''))) IN ('', 'nil', 'null', 'unknown')),
      STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now');
  `);
}

// v1 → v2: the re-derivable cwd fact, tag join tables, lane→tag backfill.
function migrateV2(db: Database.Database): void {
  if (!columnExists(db, "usage_events", "cwd")) {
    db.exec("ALTER TABLE usage_events ADD COLUMN cwd TEXT");
  }
  for (const stmt of V2_DDL) db.exec(stmt);

  db.exec(`
    INSERT OR IGNORE INTO usage_event_tags (event_id, tag)
    SELECT id,
      CASE lane
        WHEN 'pipeline' THEN 'skeleton-crew'
        WHEN 'oversight' THEN 'oversight'
        WHEN 'interactive' THEN 'interactive'
        ELSE lane
      END
    FROM usage_events
    WHERE lane IS NOT NULL AND lane != ''
  `);

  db.exec(`
    INSERT OR IGNORE INTO work_unit_tags (work_unit_id, tag)
    SELECT id, source FROM work_units WHERE source IS NOT NULL AND source != ''
  `);
}

// v2 → v3: discipline telemetry columns + session_behavior.
function migrateV3(db: Database.Database): void {
  for (const col of [
    "thinking_chars INTEGER",
    "thinking_turns INTEGER",
    "requested_effort TEXT",
  ]) {
    const name = col.split(" ")[0];
    if (!columnExists(db, "usage_events", name)) {
      db.exec(`ALTER TABLE usage_events ADD COLUMN ${col}`);
    }
  }
  for (const stmt of V3_DDL) db.exec(stmt);
}

// v3 → v4: task complexity × performance facts on work units — task_type
// (conventional-commit bucket), rework_ref (the fix/revert that reworked
// this delivery — the verifier signal), judged_json (LLM-judge verdict,
// calibration-gated).
function migrateV4(db: Database.Database): void {
  for (const col of ["task_type TEXT", "rework_ref TEXT", "judged_json TEXT"]) {
    const name = col.split(" ")[0];
    if (!columnExists(db, "work_units", name)) {
      db.exec(`ALTER TABLE work_units ADD COLUMN ${col}`);
    }
  }
}

/** Pre-v5 stores carry a CHECK that rejects the constant/none methods. */
function staleMethodCheck(db: Database.Database): boolean {
  const row = db
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'work_units'",
    )
    .get() as { sql: string } | undefined;
  return row !== undefined && !row.sql.includes("'constant'");
}

// v5: widen the points_method CHECK for points.mode (constant / strict).
// SQLite can't alter a CHECK — rebuild the table preserving ids (tag joins
// reference work_units.id).
function migrateV5(db: Database.Database): void {
  if (!staleMethodCheck(db)) return;
  db.exec(`
    BEGIN;
    CREATE TABLE work_units_v5 (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT,
      project TEXT,
      ref TEXT,
      title TEXT,
      points REAL,
      points_method TEXT CHECK (points_method IN ('explicit','label','estimated','constant','none')),
      started_at TEXT,
      delivered_at TEXT,
      diff_stats_json TEXT,
      task_type TEXT,
      rework_ref TEXT,
      judged_json TEXT,
      UNIQUE(source, ref)
    );
    INSERT INTO work_units_v5
      SELECT id, source, project, ref, title, points, points_method, started_at,
             delivered_at, diff_stats_json, task_type, rework_ref, judged_json
      FROM work_units;
    DROP TABLE work_units;
    ALTER TABLE work_units_v5 RENAME TO work_units;
    CREATE INDEX IF NOT EXISTS idx_work_units_delivered_at ON work_units(delivered_at);
    COMMIT;
  `);
}

/** Open the canonical store (creating it on first use) with schema ensured. */
export function openStore(dbPath?: string): Database.Database {
  const db = openWritable(dbPath ?? storePath());
  ensureSchema(db);
  return db;
}

/**
 * Open the store, run `fn`, close. Mirrors the reference's with_conn.
 *
 * RE-ENTRANT: a nested call for the same path reuses the outer connection
 * instead of opening its own. See `withStoreSnapshot` for why that matters —
 * and note the outer caller owns the lifetime, so a nested call never closes.
 */
let activeStore: { path: string; db: Database.Database } | null = null;

export function withStore<T>(
  fn: (db: Database.Database) => T,
  dbPath?: string,
): T {
  const path = dbPath ?? storePath();
  if (activeStore !== null && activeStore.path === path) return fn(activeStore.db);

  const db = openStore(path);
  activeStore = { path, db };
  try {
    return fn(db);
  } finally {
    activeStore = null;
    db.close();
  }
}

/**
 * Run `fn` against a single CONSISTENT snapshot of the store.
 *
 * A page assembles a dozen independent aggregates. Each used to open its own
 * connection, so a scan committing mid-assembly left the KPI row reading one
 * version of the data and the chart beneath it reading another — measured on
 * the live dashboard as a 769M-token disagreement between two numbers that
 * are the same number. One connection is not enough on its own (WAL readers
 * see each commit as it lands); the deferred read transaction is what pins
 * the view. Writers are never blocked.
 */
export function withStoreSnapshot<T>(fn: () => T, dbPath?: string): T {
  return withStore((db) => {
    db.exec("BEGIN DEFERRED");
    try {
      const out = fn();
      db.exec("COMMIT");
      return out;
    } catch (e) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // the transaction may already be gone; the original error is what matters
      }
      throw e;
    }
  }, dbPath);
}

/**
 * Insert usage events, idempotent on dedup_key. A duplicate is never inserted
 * again, but its v3 telemetry columns AND the cwd fact ARE restamped on
 * conflict — so a --full rescan backfills history without duplicating rows
 * (pre-v2 rows predate the cwd column; repo tags need it). Thinking columns
 * merge
 * with a NULL-preserving MAX: Claude Code splits one message across multiple
 * transcript lines (same message id + requestId), and a thinking-less
 * continuation line must not clobber the thinking captured from the first.
 * `requested_effort` takes the newest non-null value. Returns the number of
 * NEW rows.
 *
 * New-row detection is an explicit dedup_key existence check: `changes()`
 * reports 1 for both branches, and `last_insert_rowid()` is global across ALL
 * tables (collides with offsets/behavior inserts), so neither is reliable.
 */
export function insertUsageEvents(
  db: Database.Database,
  rows: UsageEventRow[],
): number {
  if (rows.length === 0) return 0;

  const exists = db.prepare("SELECT id FROM usage_events WHERE dedup_key = ?");
  const insert = db.prepare(`
    INSERT INTO usage_events
      (ts, source, lane, agent, model, session_id, project, input_tokens,
       output_tokens, cache_read_tokens, cache_write_tokens,
       cache_write_1h_tokens, reasoning_tokens,
       cost_usd_reported, work_ref, raw_ref, cwd, thinking_chars,
       thinking_turns, requested_effort, dedup_key)
    VALUES (@ts, @source, @lane, @agent, @model, @session_id, @project,
       @input_tokens, @output_tokens, @cache_read_tokens, @cache_write_tokens,
       @cache_write_1h_tokens, @reasoning_tokens, @cost_usd_reported,
       @work_ref, @raw_ref, @cwd,
       @thinking_chars, @thinking_turns, @requested_effort, @dedup_key)
    ON CONFLICT(dedup_key) DO UPDATE SET
      cwd = COALESCE(excluded.cwd, cwd),
      -- Fill-only, never overwrite: a codex rollout may not name its model
      -- until well after its first token_count events, so a later pass is
      -- the first to know it. An unknown model prices at $0 and disappears
      -- from every per-model cut, so learning it later has to be possible.
      model = COALESCE(model, excluded.model),
      -- Streamed messages can hit the transcript twice for one msgId:
      -- an early line with placeholder usage (output_tokens: 1) and a later
      -- line with the real numbers. Arrival order is not guaranteed, so the
      -- larger value wins — measured one-directional (later >= first) across
      -- every source, and idempotent under rescan.
      input_tokens = MAX(COALESCE(excluded.input_tokens, 0), COALESCE(input_tokens, 0)),
      output_tokens = MAX(COALESCE(excluded.output_tokens, 0), COALESCE(output_tokens, 0)),
      cache_read_tokens = MAX(COALESCE(excluded.cache_read_tokens, 0), COALESCE(cache_read_tokens, 0)),
      cache_write_tokens = MAX(COALESCE(excluded.cache_write_tokens, 0), COALESCE(cache_write_tokens, 0)),
      reasoning_tokens = MAX(COALESCE(excluded.reasoning_tokens, 0), COALESCE(reasoning_tokens, 0)),
      -- re-derived from the transcript on rescan; a later pass may be the
      -- first to carry the TTL split, so let a non-zero value win.
      cache_write_1h_tokens = MAX(
        COALESCE(excluded.cache_write_1h_tokens, 0),
        COALESCE(cache_write_1h_tokens, 0)
      ),
      thinking_chars = CASE
        WHEN excluded.thinking_chars IS NULL AND thinking_chars IS NULL THEN NULL
        ELSE MAX(COALESCE(excluded.thinking_chars, 0), COALESCE(thinking_chars, 0))
      END,
      thinking_turns = CASE
        WHEN excluded.thinking_turns IS NULL AND thinking_turns IS NULL THEN NULL
        ELSE MAX(COALESCE(excluded.thinking_turns, 0), COALESCE(thinking_turns, 0))
      END,
      requested_effort = COALESCE(excluded.requested_effort, requested_effort)
  `);
  const lastId = db.prepare("SELECT last_insert_rowid() AS id");

  // ONE transaction for the batch. Autocommit meant a WAL frame + fsync per
  // row, so a --full rescan over a million transcript rows paid a million
  // commits. The whole scan is idempotent, so batching costs no safety.
  const runAll = db.transaction((batch: UsageEventRow[]): number => {
    let count = 0;
    for (const row of batch) {
      const already = exists.get(row.dedup_key) as { id: number } | undefined;
      insert.run({
        ts: null,
        source: null,
        lane: null,
        agent: null,
        model: null,
        session_id: null,
        project: null,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        cache_write_1h_tokens: 0,
        reasoning_tokens: 0,
        cost_usd_reported: null,
        work_ref: null,
        raw_ref: null,
        cwd: null,
        thinking_chars: null,
        thinking_turns: null,
        requested_effort: null,
        ...stripTags(row),
      });
      if (!already) {
        const { id } = lastId.get() as { id: number };
        insertEventTags(db, id, row.tags ?? null);
        count += 1;
      }
    }
    return count;
  });
  // Acquire the writer before dedup reads. A deferred transaction can fail
  // to upgrade its WAL snapshot when a backfill worker commits in between.
  return runAll.immediate(rows);
}

function stripTags(row: UsageEventRow): Omit<UsageEventRow, "tags"> {
  const rest = { ...row };
  delete rest.tags;
  return rest;
}

/** Insert tag rows for an event id (idempotent). null/[] is a no-op. */
export function insertEventTags(
  db: Database.Database,
  eventId: number,
  tags: string[] | null,
): void {
  if (!tags || tags.length === 0) return;
  const stmt = db.prepare(
    "INSERT OR IGNORE INTO usage_event_tags (event_id, tag) VALUES (?, ?)",
  );
  for (const tag of tags) stmt.run(eventId, tag);
}

export function countUsageEvents(db: Database.Database): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM usage_events").get() as {
    n: number;
  };
  return row.n;
}

/**
 * Upsert session-level behavioral signals keyed on (source, session_id,
 * model). Counts are full replacements (the behavior pass re-parses the whole
 * session file).
 */
// -------------------------------------------------------------------
// repo_events (v6) — dated per-repo config events derived from git
// -------------------------------------------------------------------

export interface RepoEventRow {
  repo: string;
  kind: string;
  ref: string;
  at: string;
}

export function insertRepoEvent(db: Database.Database, e: RepoEventRow): void {
  db.prepare(
    "INSERT OR IGNORE INTO repo_events (repo, kind, ref, at) VALUES (?,?,?,?)",
  ).run(e.repo, e.kind, e.ref, e.at);
}

export function repoEvents(
  db: Database.Database,
  kind?: string,
): RepoEventRow[] {
  if (kind) {
    return db
      .prepare(
        "SELECT repo, kind, ref, at FROM repo_events WHERE kind = ? ORDER BY at",
      )
      .all(kind) as RepoEventRow[];
  }
  return db
    .prepare("SELECT repo, kind, ref, at FROM repo_events ORDER BY at")
    .all() as RepoEventRow[];
}

export interface AgentEventRow {
  ts: string;
  ms?: number | null;
  provider: string;
  session_id: string;
  agent_id?: string | null;
  event: string;
  tool?: string | null;
  state?: string | null;
  activity?: string | null;
  success?: boolean | null;
  cwd?: string | null;
  dedup_key: string;
}

/**
 * Append hook events. INSERT OR IGNORE on dedup_key: the emitter stamps a
 * uuid per event, so a --full rescan replays the same file harmlessly while
 * two distinct events in the same millisecond both survive.
 */
export function insertAgentEvents(
  db: Database.Database,
  rows: AgentEventRow[],
): number {
  if (rows.length === 0) return 0;
  const insert = db.prepare(`
    INSERT OR IGNORE INTO agent_events
      (ts, ms, provider, session_id, agent_id, event, tool, state, activity,
       success, cwd, dedup_key)
    VALUES (@ts, @ms, @provider, @session_id, @agent_id, @event, @tool, @state,
       @activity, @success, @cwd, @dedup_key)
  `);
  let inserted = 0;
  const run = db.transaction((batch: AgentEventRow[]) => {
    for (const r of batch) {
      const res = insert.run({
        ts: r.ts,
        ms: r.ms ?? null,
        provider: r.provider,
        session_id: r.session_id,
        agent_id: r.agent_id ?? "main",
        event: r.event,
        tool: r.tool ?? null,
        state: r.state ?? null,
        activity: r.activity ?? null,
        success: r.success === null || r.success === undefined ? null : r.success ? 1 : 0,
        cwd: r.cwd ?? null,
        dedup_key: r.dedup_key,
      });
      inserted += res.changes;
    }
  });
  run(rows);
  return inserted;
}

export function upsertSessionBehavior(
  db: Database.Database,
  b: SessionBehaviorRow,
): void {
  db.prepare(
    `
    INSERT INTO session_behavior
      (source, session_id, model, session_at, turns, tool_calls, edits_total,
       edits_wo_read, writes_new, file)
    VALUES (?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(source, session_id, model, file) DO UPDATE SET
      session_at = excluded.session_at,
      turns = excluded.turns,
      tool_calls = excluded.tool_calls,
      edits_total = excluded.edits_total,
      edits_wo_read = excluded.edits_wo_read,
      writes_new = excluded.writes_new,
      file = excluded.file
  `,
  ).run(
    b.source,
    b.session_id,
    b.model,
    b.session_at ?? null,
    b.turns ?? 0,
    b.tool_calls ?? 0,
    b.edits_total ?? 0,
    b.edits_wo_read ?? 0,
    b.writes_new ?? 0,
    b.file ?? "",
  );
}

/**
 * Upsert a work unit keyed on (source, ref). INSERT OR REPLACE so a rescan
 * refreshes points/diff stats; a :tags list is written for the upserted row.
 * `rework_ref` and `judged_json` CARRY FORWARD from the existing row when
 * the incoming one doesn't set them — a rescan must never wipe the rework
 * verifier stamp or a paid-for judge verdict.
 */
export function upsertWorkUnit(db: Database.Database, u: WorkUnitRow): void {
  const diff =
    u.diff_stats_json == null
      ? null
      : typeof u.diff_stats_json === "string"
        ? u.diff_stats_json
        : JSON.stringify(u.diff_stats_json);

  const existing = db
    .prepare(
      "SELECT task_type, rework_ref, judged_json FROM work_units WHERE source = ? AND ref = ?",
    )
    .get(u.source ?? null, u.ref ?? null) as
    | {
        task_type: string | null;
        rework_ref: string | null;
        judged_json: string | null;
      }
    | undefined;

  db.prepare(
    `
    INSERT OR REPLACE INTO work_units
      (source, project, ref, title, points, points_method, started_at,
       delivered_at, diff_stats_json, task_type, rework_ref, judged_json)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
  `,
  ).run(
    u.source ?? null,
    u.project ?? null,
    u.ref ?? null,
    u.title ?? null,
    u.points ?? null,
    u.points_method ?? null,
    u.started_at ?? null,
    u.delivered_at ?? null,
    diff,
    u.task_type ?? existing?.task_type ?? null,
    u.rework_ref ?? existing?.rework_ref ?? null,
    u.judged_json ?? existing?.judged_json ?? null,
  );

  if (u.tags && u.tags.length > 0) {
    const row = db
      .prepare("SELECT id FROM work_units WHERE source = ? AND ref = ?")
      .get(u.source ?? null, u.ref ?? null) as { id: number } | undefined;
    if (row) {
      const stmt = db.prepare(
        "INSERT OR IGNORE INTO work_unit_tags (work_unit_id, tag) VALUES (?, ?)",
      );
      for (const tag of u.tags) stmt.run(row.id, tag);
    }
  }
}

/** Stamp the rework verifier: `ref` was reworked by `reworkRef`. */
export function setWorkUnitRework(
  db: Database.Database,
  source: string,
  ref: string,
  reworkRef: string,
): void {
  db.prepare(
    "UPDATE work_units SET rework_ref = ? WHERE source = ? AND ref = ? AND rework_ref IS NULL",
  ).run(reworkRef, source, ref);
}

/** Store an LLM-judge verdict (cached; overwritten only by an explicit re-judge). */
export function setWorkUnitJudged(
  db: Database.Database,
  source: string,
  ref: string,
  judgedJson: string,
): void {
  db.prepare(
    "UPDATE work_units SET judged_json = ? WHERE source = ? AND ref = ?",
  ).run(judgedJson, source, ref);
}

export function countWorkUnits(db: Database.Database): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM work_units").get() as {
    n: number;
  };
  return row.n;
}

// -------------------------------------------------------------------
// model_rates
// -------------------------------------------------------------------

export interface ModelRate {
  model: string;
  input_per_m: number;
  output_per_m: number;
  cache_read_per_m: number;
  cache_write_per_m: number;
  /** Anthropic 1-hour cache-write rate; null/0 means "same as cache_write_per_m". */
  cache_write_1h_per_m?: number | null;
  effective_date?: string | null;
  source?: string | null;
}

/** model → its dated rate rows, NEWEST FIRST. See `matchAt` in rates.ts. */
export type RateBook = Map<string, ModelRate[]>;

// Keyed by (model, effective_date): re-running a sync on the same day updates
// that day's row in place, while a later date appends a new epoch.
export function upsertModelRate(db: Database.Database, r: ModelRate): void {
  db.prepare(
    `
    INSERT OR REPLACE INTO model_rates
      (model, input_per_m, output_per_m, cache_read_per_m, cache_write_per_m,
       cache_write_1h_per_m, effective_date, source)
    VALUES (?,?,?,?,?,?,?,?)
  `,
  ).run(
    r.model,
    r.input_per_m ?? 0,
    r.output_per_m ?? 0,
    r.cache_read_per_m ?? 0,
    r.cache_write_per_m ?? 0,
    r.cache_write_1h_per_m ?? null,
    r.effective_date ?? "1970-01-01",
    r.source ?? null,
  );
}

/** Every rate row, grouped by model and sorted newest effective_date first. */
export function allModelRates(db: Database.Database): RateBook {
  const rows = db
    .prepare(
      `SELECT model, input_per_m, output_per_m, cache_read_per_m, cache_write_per_m,
              cache_write_1h_per_m, effective_date, source
       FROM model_rates ORDER BY model, effective_date DESC`,
    )
    .all() as ModelRate[];
  const book: RateBook = new Map();
  for (const r of rows) {
    const list = book.get(r.model);
    if (list) list.push(r);
    else book.set(r.model, [r]);
  }
  return book;
}

/** Distinct effective_dates across the whole book, ascending — the rate epochs. */
export function rateEpochs(book: RateBook): string[] {
  const dates = new Set<string>();
  for (const rows of book.values()) {
    for (const r of rows) dates.add(r.effective_date ?? "1970-01-01");
  }
  return [...dates].sort();
}

// -------------------------------------------------------------------
// ingest_offsets
// -------------------------------------------------------------------

export function getOffset(
  db: Database.Database,
  source: string,
  cursorKey: string,
): string | null {
  const row = db
    .prepare(
      "SELECT cursor_value AS v FROM ingest_offsets WHERE source = ? AND cursor_key = ?",
    )
    .get(source, cursorKey) as { v: string } | undefined;
  return row?.v ?? null;
}

export function putOffset(
  db: Database.Database,
  source: string,
  cursorKey: string,
  value: string | number,
): void {
  db.prepare(
    "INSERT OR REPLACE INTO ingest_offsets (source, cursor_key, cursor_value) VALUES (?,?,?)",
  ).run(source, cursorKey, String(value));
}

export function deleteOffset(db: Database.Database, source: string, cursorKey: string): void {
  db.prepare("DELETE FROM ingest_offsets WHERE source = ? AND cursor_key = ?").run(source, cursorKey);
}

/** Every cursor whose key starts with `prefix`, across all sources. */
export function offsetsWithPrefix(
  db: Database.Database,
  prefix: string,
): { source: string; key: string; value: string }[] {
  return db
    .prepare(
      `SELECT source, cursor_key AS key, cursor_value AS value FROM ingest_offsets
        WHERE substr(cursor_key, 1, ?) = ? ORDER BY source, cursor_key`,
    )
    .all(prefix.length, prefix) as { source: string; key: string; value: string }[];
}

export function offsetsFor(
  db: Database.Database,
  source: string,
): Map<string, string> {
  const rows = db
    .prepare(
      "SELECT cursor_key AS k, cursor_value AS v FROM ingest_offsets WHERE source = ?",
    )
    .all(source) as { k: string; v: string }[];
  return new Map(rows.map((r) => [r.k, r.v]));
}

// -------------------------------------------------------------------
// session_tags (operator/hook/API tag registrations)
// -------------------------------------------------------------------

export function upsertSessionTags(
  db: Database.Database,
  source: string,
  sessionId: string,
  tags: string[],
  registeredAt?: string,
): void {
  db.prepare(
    `
    INSERT OR REPLACE INTO session_tags (source, session_id, tags_json, registered_at)
    VALUES (?,?,?,?)
  `,
  ).run(
    source,
    sessionId,
    JSON.stringify(tags),
    registeredAt ?? new Date().toISOString(),
  );
}

export function getSessionTags(
  db: Database.Database,
  source: string | null | undefined,
  sessionId: string | null | undefined,
): string[] | null {
  if (!source || !sessionId) return null;
  const row = db
    .prepare(
      "SELECT tags_json AS j FROM session_tags WHERE source = ? AND session_id = ?",
    )
    .get(source, sessionId) as { j: string } | undefined;
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.j);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
