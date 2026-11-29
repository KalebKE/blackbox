import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { paths } from "./config";

/**
 * Connection + path boundary.
 *
 * Two databases, two rules:
 *  - the canonical store (`~/.blackbox/blackbox.db`) is the ONLY database
 *    blackbox ever writes;
 *  - the Skeleton Crew stores are opened strictly read-only (WAL mode makes
 *    cross-process reads safe while they're written): the desktop server's
 *    events.db (default), and — only when configured — the retired legacy
 *    pipeline's events.db for history.
 *
 * Path resolution lives in config.ts (env > config.yaml > default); this
 * facade keeps the historical `config.*Path()` API for the many callers.
 */

export const config = {
  storeDbPath: (): string => paths.storeDb(),
  eventsDbPath: (): string => paths.eventsDb(),
  legacyEventsDbPath: (): string | null => paths.legacyEventsDb(),
  rulesPath: (): string => paths.rulesFile(),
  sessionTagsPath: (): string => paths.sessionTags(),
  litellmLogPath: (): string => paths.litellmLog(),
  claudeRoot: (): string => paths.claudeRoot(),
  codexRoot: (): string => paths.codexRoot(),
  antigravityRoot: (): string => paths.antigravityRoot(),
};

/** Open (creating parent dirs) a writable SQLite db in WAL mode. */
export function openWritable(dbPath: string): Database.Database {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  return db;
}

/**
 * Open a database strictly read-only. Throws if the file doesn't exist —
 * callers that tolerate absence (e.g. crew queries when the crew store isn't
 * present) catch and degrade.
 */
export function openReadonly(dbPath: string): Database.Database {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  db.pragma("busy_timeout = 5000");
  return db;
}

/** Run `fn` against a read-only events.db connection, closing it after. */
export function withEventsDb<T>(fn: (db: Database.Database) => T, dbPath?: string): T {
  const db = openReadonly(dbPath ?? config.eventsDbPath());
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

/**
 * Run `fn` against the retired legacy pipeline's events.db (read-only). Throws
 * when no legacy store is configured (BLACKBOX_LEGACY_EVENTS_DB or
 * `integrations.skeleton_crew.legacy_events_db`) — callers that treat it as
 * optional history catch and degrade.
 */
export function withLegacyEventsDb<T>(fn: (db: Database.Database) => T, dbPath?: string): T {
  const resolved = dbPath ?? config.legacyEventsDbPath();
  if (resolved === null) {
    throw new Error(
      "legacy skeleton-crew events.db not configured — set BLACKBOX_LEGACY_EVENTS_DB or integrations.skeleton_crew.legacy_events_db",
    );
  }
  return withEventsDb(fn, resolved);
}
