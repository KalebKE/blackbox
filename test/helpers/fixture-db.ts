import Database from "better-sqlite3";
import path from "node:path";

/**
 * Per-test crew events.db fixture. Creates a throwaway SQLite file with the
 * exact projection tables the crew-queries slice reads and seeds it with
 * direct SQL. The real events.db is never touched.
 */

const DDL = [
  `CREATE TABLE IF NOT EXISTS work_item_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    work_item_id TEXT NOT NULL,
    repo_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    node_id TEXT,
    sha TEXT,
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`,
  `CREATE TABLE IF NOT EXISTS work_item_events_archive (
    id INTEGER PRIMARY KEY,
    work_item_id TEXT NOT NULL,
    repo_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    node_id TEXT,
    sha TEXT,
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS node_executions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    work_item_id TEXT NOT NULL,
    repo_id TEXT,
    node_id TEXT NOT NULL,
    session_id TEXT,
    model TEXT,
    agent_type TEXT,
    input_tokens INTEGER,
    output_tokens INTEGER,
    cache_read_tokens INTEGER,
    cost_usd REAL,
    elapsed_ms INTEGER,
    exit_status TEXT,
    quality_metrics_json TEXT,
    started_at TEXT,
    completed_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS work_item_visibility (
    work_item_id TEXT PRIMARY KEY,
    repo_id TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'pipeline',
    operator_visible INTEGER NOT NULL DEFAULT 1,
    diagnostic_run_id TEXT,
    classified_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    completed_at TEXT,
    completion_status TEXT,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`,
];

export function createFixtureDb(dir: string, name = "events.db"): string {
  const dbPath = path.join(dir, name);
  const db = new Database(dbPath);
  for (const stmt of DDL) db.exec(stmt);
  db.close();
  return dbPath;
}

export interface FixtureExecution {
  work_item_id?: string;
  node_id: string;
  model?: string | null;
  exit_status?: string | null;
  started_at?: string;
}

/** Seed a node_executions row — crew's durable per-node projection. */
export function insertExecution(dbPath: string, e: FixtureExecution): void {
  const db = new Database(dbPath);
  db.prepare(
    `INSERT INTO node_executions (work_item_id, repo_id, node_id, model, exit_status, started_at)
     VALUES (?,?,?,?,?,?)`,
  ).run(
    e.work_item_id ?? "wi1",
    "billfold",
    e.node_id,
    e.model ?? null,
    e.exit_status ?? null,
    e.started_at ?? new Date().toISOString(),
  );
  db.close();
}

/** Seed an ARCHIVED event (crew rotates work_item_events into an archive). */
export function insertArchivedEvent(dbPath: string, e: FixtureEvent): void {
  const db = new Database(dbPath);
  db.prepare(
    `INSERT INTO work_item_events_archive (work_item_id, repo_id, event_type, node_id, sha, payload_json, created_at)
     VALUES (?,?,?,?,?,?,?)`,
  ).run(
    e.work_item_id ?? "wi1",
    e.repo_id ?? "billfold",
    e.event_type,
    e.node_id ?? null,
    null,
    JSON.stringify(e.payload ?? {}),
    e.created_at ?? new Date().toISOString(),
  );
  db.close();
}

export interface FixtureEvent {
  work_item_id?: string;
  repo_id?: string;
  event_type: string;
  node_id?: string | null;
  payload?: object;
  created_at?: string;
}

export function insertEvent(dbPath: string, e: FixtureEvent): void {
  const db = new Database(dbPath);
  db.prepare(
    `INSERT INTO work_item_events (work_item_id, repo_id, event_type, node_id, sha, payload_json, created_at)
     VALUES (?,?,?,?,?,?,?)`,
  ).run(
    e.work_item_id ?? "wi1",
    e.repo_id ?? "billfold",
    e.event_type,
    e.node_id ?? null,
    null,
    JSON.stringify(e.payload ?? {}),
    e.created_at ?? new Date().toISOString(),
  );
  db.close();
}
