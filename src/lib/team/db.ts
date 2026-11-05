import type Database from "better-sqlite3";
import { withStore } from "../store";

export function migrateTeam(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS team_members (id TEXT PRIMARY KEY, login TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('admin','member')), active INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE IF NOT EXISTS team_repos (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, installation_id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS team_sessions (hash TEXT PRIMARY KEY, member_id TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS team_oauth (hash TEXT PRIMARY KEY, return_to TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS team_devices (id TEXT PRIMARY KEY, member_id TEXT, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, repos_json TEXT, created_at TEXT NOT NULL, last_seen TEXT, revoked INTEGER NOT NULL DEFAULT 0, status_json TEXT, verifier INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS team_pairings (id TEXT PRIMARY KEY, secret_hash TEXT NOT NULL, name TEXT NOT NULL, expires INTEGER NOT NULL, member_id TEXT, device_id TEXT);
    CREATE TABLE IF NOT EXISTS team_receipts (device_id TEXT NOT NULL, id TEXT NOT NULL, hash TEXT NOT NULL, received_at TEXT NOT NULL, PRIMARY KEY(device_id,id));
    CREATE TABLE IF NOT EXISTS team_origins (kind TEXT NOT NULL, source_key TEXT NOT NULL, device_id TEXT NOT NULL, member_id TEXT, historical INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(kind,source_key,device_id));
    CREATE TABLE IF NOT EXISTS team_session_workflows(source_key TEXT PRIMARY KEY, workflow_json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS team_context (device_id TEXT NOT NULL, source TEXT NOT NULL, session TEXT NOT NULL, repo TEXT NOT NULL, task TEXT, workflow TEXT, pr INTEGER, revision INTEGER NOT NULL, PRIMARY KEY(device_id,source,session));
    CREATE TABLE IF NOT EXISTS team_usage_context(source_key TEXT PRIMARY KEY,repo TEXT NOT NULL,branch TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS team_native_ids (native_id TEXT PRIMARY KEY, source_key TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS team_imports (device_id TEXT NOT NULL, id TEXT NOT NULL, totals_json TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(device_id,id));
  `);
  if (
    !(
      db.prepare("PRAGMA table_info(team_devices)").all() as { name: string }[]
    ).some((c) => c.name === "verifier")
  )
    db.exec(
      "ALTER TABLE team_devices ADD COLUMN verifier INTEGER NOT NULL DEFAULT 0",
    );
}
export function withTeam<T>(
  fn: (db: Database.Database) => T,
  file?: string,
): T {
  return withStore((db) => {
    migrateTeam(db);
    return fn(db);
  }, file);
}
export interface TeamRepo {
  id: string;
  name: string;
  installation_id: string;
}
export function teamRepos(): TeamRepo[] {
  return withTeam(
    (db) =>
      db.prepare("SELECT * FROM team_repos ORDER BY name").all() as TeamRepo[],
  );
}
