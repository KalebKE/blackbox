import type Database from "better-sqlite3";

/** Additive ledger. Legacy usage, points, and delivery records are untouched. */
export function migrateDeliveries(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS delivery_events (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, received_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS deliveries (
      id TEXT PRIMARY KEY, repo_id TEXT NOT NULL, repo TEXT NOT NULL,
      number INTEGER NOT NULL, updated_at TEXT NOT NULL, synced_at TEXT NOT NULL,
      snapshot_json TEXT NOT NULL, UNIQUE(repo_id, number)
    );
    CREATE TABLE IF NOT EXISTS delivery_memberships (
      delivery_id TEXT PRIMARY KEY, group_id TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS delivery_links (
      kind TEXT NOT NULL, source_key TEXT NOT NULL, delivery_id TEXT NOT NULL,
      PRIMARY KEY(kind, source_key, delivery_id)
    );
    CREATE TABLE IF NOT EXISTS delivery_assessments (
      id TEXT PRIMARY KEY, group_id TEXT NOT NULL, input_hash TEXT NOT NULL,
      configuration TEXT NOT NULL, created_at TEXT NOT NULL,
      status TEXT NOT NULL, result_json TEXT NOT NULL, cost_usd REAL,
      usage_json TEXT NOT NULL, error TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_delivery_assessments_group
      ON delivery_assessments(group_id, created_at);
    CREATE TABLE IF NOT EXISTS delivery_evidence (
      id TEXT PRIMARY KEY, delivery_id TEXT NOT NULL, revision TEXT NOT NULL,
      occurred_at TEXT NOT NULL, payload_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_delivery_evidence_delivery
      ON delivery_evidence(delivery_id, occurred_at);
    CREATE TABLE IF NOT EXISTS delivery_jobs (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, payload_json TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'queued', attempts INTEGER NOT NULL DEFAULT 0,
      available_at TEXT NOT NULL, lease_until TEXT, lease_token TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, error TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_delivery_jobs_ready
      ON delivery_jobs(state, available_at);
  `);
  for (const table of ["delivery_events", "delivery_assessments", "delivery_evidence"]) {
    for (const action of ["UPDATE", "DELETE"]) db.exec(`
      CREATE TRIGGER IF NOT EXISTS ${table}_no_${action.toLowerCase()}
      BEFORE ${action} ON ${table}
      BEGIN SELECT RAISE(ABORT, '${table} is immutable'); END;
    `);
  }
}
