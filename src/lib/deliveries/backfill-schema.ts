import type Database from 'better-sqlite3';
export function migrateBackfill(db:Database.Database){db.exec(`
CREATE INDEX IF NOT EXISTS idx_delivery_memberships_group ON delivery_memberships(group_id);
CREATE TABLE IF NOT EXISTS delivery_backfill_runs (
 id TEXT PRIMARY KEY,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,configuration TEXT NOT NULL,
 protocol_json TEXT NOT NULL,budget_usd REAL NOT NULL,budget_used_usd REAL NOT NULL DEFAULT 0,
 state TEXT NOT NULL DEFAULT 'preparing'
);
CREATE TABLE IF NOT EXISTS delivery_backfill_jobs (
 id TEXT PRIMARY KEY,run_id TEXT NOT NULL,group_id TEXT NOT NULL,input_hash TEXT NOT NULL,
 state TEXT NOT NULL DEFAULT 'queued',attempts INTEGER NOT NULL DEFAULT 0,lease_token TEXT,lease_until TEXT,
 assessment_id TEXT,error TEXT,reserved_usd REAL NOT NULL DEFAULT 0,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
 UNIQUE(run_id,group_id)
);
CREATE INDEX IF NOT EXISTS idx_delivery_backfill_queue ON delivery_backfill_jobs(run_id,state,created_at);
`);}
