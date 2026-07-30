import type Database from "better-sqlite3";
import { config, openWritable } from "./db";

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
 * (v3), repo_events (v6).
 */

export const SCHEMA_VERSION = 6;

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
    model TEXT PRIMARY KEY,
    input_per_m REAL,
    output_per_m REAL,
    cache_read_per_m REAL,
    cache_write_per_m REAL,
    effective_date TEXT,
    source TEXT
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

const V3_DDL = [
  `CREATE TABLE IF NOT EXISTS session_behavior (
    source TEXT NOT NULL,
    session_id TEXT NOT NULL,
    model TEXT NOT NULL,
    last_ts TEXT,
    turns INTEGER DEFAULT 0,
    tool_calls INTEGER DEFAULT 0,
    edits_total INTEGER DEFAULT 0,
    edits_wo_read INTEGER DEFAULT 0,
    file TEXT,
    PRIMARY KEY (source, session_id, model)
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
  cache_write_tokens?: number;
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
  last_ts?: string | null;
  turns?: number;
  tool_calls?: number;
  edits_total?: number;
  edits_wo_read?: number;
  file?: string | null;
}

export interface WorkUnitRow {
  source?: string | null;
  project?: string | null;
  ref?: string | null;
  title?: string | null;
  points?: number | null;
  points_method?: "explicit" | "label" | "estimated" | "constant" | "none" | null;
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

function columnExists(db: Database.Database, table: string, col: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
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
  if (v < 3 || !columnExists(db, "usage_events", "thinking_chars")) migrateV3(db);
  if (v < 4 || !columnExists(db, "work_units", "task_type")) migrateV4(db);
  if (v < 5 || staleMethodCheck(db)) migrateV5(db);
  if (v < 6 || !tableExists(db, "repo_events")) migrateV6(db);
  if (v < SCHEMA_VERSION) db.pragma(`user_version = ${SCHEMA_VERSION}`);
}

function tableExists(db: Database.Database, table: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table);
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
  for (const col of ["thinking_chars INTEGER", "thinking_turns INTEGER", "requested_effort TEXT"]) {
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
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'work_units'")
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

/** Open the store, run `fn`, close. Mirrors the reference's with_conn. */
export function withStore<T>(fn: (db: Database.Database) => T, dbPath?: string): T {
  const db = openStore(dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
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
export function insertUsageEvents(db: Database.Database, rows: UsageEventRow[]): number {
  if (rows.length === 0) return 0;

  const exists = db.prepare("SELECT id FROM usage_events WHERE dedup_key = ?");
  const insert = db.prepare(`
    INSERT INTO usage_events
      (ts, source, lane, agent, model, session_id, project, input_tokens,
       output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens,
       cost_usd_reported, work_ref, raw_ref, cwd, thinking_chars,
       thinking_turns, requested_effort, dedup_key)
    VALUES (@ts, @source, @lane, @agent, @model, @session_id, @project,
       @input_tokens, @output_tokens, @cache_read_tokens, @cache_write_tokens,
       @reasoning_tokens, @cost_usd_reported, @work_ref, @raw_ref, @cwd,
       @thinking_chars, @thinking_turns, @requested_effort, @dedup_key)
    ON CONFLICT(dedup_key) DO UPDATE SET
      cwd = COALESCE(excluded.cwd, cwd),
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

  let count = 0;
  for (const row of rows) {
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
}

function stripTags(row: UsageEventRow): Omit<UsageEventRow, "tags"> {
  const { tags: _tags, ...rest } = row;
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
  const row = db.prepare("SELECT COUNT(*) AS n FROM usage_events").get() as { n: number };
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

export function repoEvents(db: Database.Database, kind?: string): RepoEventRow[] {
  if (kind) {
    return db
      .prepare("SELECT repo, kind, ref, at FROM repo_events WHERE kind = ? ORDER BY at")
      .all(kind) as RepoEventRow[];
  }
  return db
    .prepare("SELECT repo, kind, ref, at FROM repo_events ORDER BY at")
    .all() as RepoEventRow[];
}

export function upsertSessionBehavior(db: Database.Database, b: SessionBehaviorRow): void {
  db.prepare(`
    INSERT INTO session_behavior
      (source, session_id, model, last_ts, turns, tool_calls, edits_total,
       edits_wo_read, file)
    VALUES (?,?,?,?,?,?,?,?,?)
    ON CONFLICT(source, session_id, model) DO UPDATE SET
      last_ts = excluded.last_ts,
      turns = excluded.turns,
      tool_calls = excluded.tool_calls,
      edits_total = excluded.edits_total,
      edits_wo_read = excluded.edits_wo_read,
      file = excluded.file
  `).run(
    b.source,
    b.session_id,
    b.model,
    b.last_ts ?? null,
    b.turns ?? 0,
    b.tool_calls ?? 0,
    b.edits_total ?? 0,
    b.edits_wo_read ?? 0,
    b.file ?? null,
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
    | { task_type: string | null; rework_ref: string | null; judged_json: string | null }
    | undefined;

  db.prepare(`
    INSERT OR REPLACE INTO work_units
      (source, project, ref, title, points, points_method, started_at,
       delivered_at, diff_stats_json, task_type, rework_ref, judged_json)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(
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
  db.prepare("UPDATE work_units SET judged_json = ? WHERE source = ? AND ref = ?").run(
    judgedJson,
    source,
    ref,
  );
}

export function countWorkUnits(db: Database.Database): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM work_units").get() as { n: number };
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
  effective_date?: string | null;
  source?: string | null;
}

export function upsertModelRate(db: Database.Database, r: ModelRate): void {
  db.prepare(`
    INSERT OR REPLACE INTO model_rates
      (model, input_per_m, output_per_m, cache_read_per_m, cache_write_per_m,
       effective_date, source)
    VALUES (?,?,?,?,?,?,?)
  `).run(
    r.model,
    r.input_per_m ?? 0,
    r.output_per_m ?? 0,
    r.cache_read_per_m ?? 0,
    r.cache_write_per_m ?? 0,
    r.effective_date ?? null,
    r.source ?? null,
  );
}

export function allModelRates(db: Database.Database): Map<string, ModelRate> {
  const rows = db
    .prepare(
      "SELECT model, input_per_m, output_per_m, cache_read_per_m, cache_write_per_m, effective_date, source FROM model_rates",
    )
    .all() as ModelRate[];
  return new Map(rows.map((r) => [r.model, r]));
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
    .prepare("SELECT cursor_value AS v FROM ingest_offsets WHERE source = ? AND cursor_key = ?")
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

export function offsetsFor(db: Database.Database, source: string): Map<string, string> {
  const rows = db
    .prepare("SELECT cursor_key AS k, cursor_value AS v FROM ingest_offsets WHERE source = ?")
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
  db.prepare(`
    INSERT OR REPLACE INTO session_tags (source, session_id, tags_json, registered_at)
    VALUES (?,?,?,?)
  `).run(source, sessionId, JSON.stringify(tags), registeredAt ?? new Date().toISOString());
}

export function getSessionTags(
  db: Database.Database,
  source: string | null | undefined,
  sessionId: string | null | undefined,
): string[] | null {
  if (!source || !sessionId) return null;
  const row = db
    .prepare("SELECT tags_json AS j FROM session_tags WHERE source = ? AND session_id = ?")
    .get(source, sessionId) as { j: string } | undefined;
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.j);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
