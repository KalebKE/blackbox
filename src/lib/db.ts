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
 *  - the pipeline events.db (skeleton-crew integration) is opened strictly
 *    read-only (WAL mode makes cross-process reads safe while it's written).
 *
 * Path resolution lives in config.ts (env > config.yaml > default); this
 * facade keeps the historical `config.*Path()` API for the many callers.
 */

export const config = {
  storeDbPath: (): string => paths.storeDb(),
  eventsDbPath: (): string => paths.eventsDb(),
  rulesPath: (): string => paths.rulesFile(),
  sessionTagsPath: (): string => paths.sessionTags(),
  litellmLogPath: (): string => paths.litellmLog(),
  claudeRoot: (): string => paths.claudeRoot(),
  codexRoot: (): string => paths.codexRoot(),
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
