import Database from "better-sqlite3";
import path from "node:path";

/**
 * Per-test crew events.db fixture. Creates a throwaway SQLite file with the
 * exact tables blackbox reads — the desktop server's `work_item_events`
 * (workflow_* events) and the legacy projections — and seeds it with direct
 * SQL. The real stores are never touched.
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

/** Seed a desktop `workflow_terminal_saved` record (one save of one terminal). */
export function insertTerminal(dbPath: string, payload: Record<string, unknown>): void {
  insertEvent(dbPath, {
    work_item_id: "_workflow_catalog",
    repo_id: "_workflows",
    event_type: "workflow_terminal_saved",
    payload,
  });
}

/** Seed a desktop run's `workflow_state_snapshot` (`state` is the run). */
export function insertRunSnapshot(
  dbPath: string,
  runId: string,
  state: Record<string, unknown>,
  created_at?: string,
): void {
  insertEvent(dbPath, {
    work_item_id: `workflow_run:${runId}`,
    repo_id: "_workflows",
    event_type: "workflow_state_snapshot",
    payload: { cause: "test", state: { id: runId, ...state } },
    created_at,
  });
}

const HEAD = "a".repeat(40);
const MERGE = "b".repeat(40);

export interface FixtureRunOptions {
  repo_id?: string;
  repository?: string;
  pr?: number;
  merged?: boolean;
  merged_at?: string;
  ci?: "passed" | "failed" | "pending";
  implementation_model?: string;
  implementation_at?: string;
  reviews?: string[];
  executions?: Record<string, unknown>[];
}

/**
 * A run state in the shape the desktop server snapshots: effective graph
 * (typed nodes), node states with outputs, executions, review history.
 */
export function runState(runId: string, o: FixtureRunOptions = {}): Record<string, unknown> {
  const repository = o.repository ?? "acme/app";
  const pr = o.pr ?? 7;
  const at = o.implementation_at ?? new Date().toISOString();
  return {
    status: o.merged ? "completed" : "running",
    input: { repo_id: o.repo_id ?? "app" },
    workflow_id: "plan_implement_review",
    revision: "r1",
    created_at: at,
    updated_at: at,
    effective_graph: {
      nodes: [
        { id: "implementation", type: "agent" },
        { id: "review", type: "team", completion: { mode: "verified_review" } },
        { id: "open_pr", type: "action", action: { type: "open_pr" } },
        { id: "ci_repair", type: "pr_repair" },
        { id: "delivery", type: "action", action: { type: "enqueue_merge" } },
      ],
    },
    nodes: {
      implementation: { status: "passed", completed_at: at, outputs: { commit: HEAD } },
      review: { status: "passed", outputs: {} },
      open_pr: {
        status: "passed",
        completed_at: at,
        outputs: { pr_number: pr, pr_url: `https://github.com/${repository}/pull/${pr}`, head_sha: HEAD },
      },
      ci_repair: { status: o.ci ?? "passed", outputs: { pr_number: pr, head_sha: HEAD } },
      delivery: o.merged
        ? {
            status: "passed",
            completed_at: o.merged_at ?? at,
            outputs: {
              merged: true,
              merge_commit_sha: MERGE,
              merged_head_sha: HEAD,
              head_sha: HEAD,
              merged_at: o.merged_at ?? at,
              merged_outside_run: { pull_request_number: pr },
            },
          }
        : { status: "pending", outputs: {} },
    },
    executions: Object.fromEntries(
      (
        o.executions ?? [
          {
            node_id: "implementation",
            created_at: at,
            selection: { agent: "claude-code", model: "opus" },
            result: { usage: { model: o.implementation_model ?? "claude-opus-5-5" }, native_session_id: "s-impl" },
          },
        ]
      ).map((x, i) => [`${runId}/${String(x.node_id)}/single/${i}/0`, x]),
    ),
    review_history: {
      review: (o.reviews ?? ["passed"]).map((decision, i) => ({ iteration: i + 1, receipt: { decision } })),
    },
  };
}
