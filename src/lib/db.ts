import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Connection + path boundary.
 *
 * Two databases, two rules:
 *  - the canonical store (`~/.blackbox/blackbox.db`) is the ONLY database
 *    blackbox ever writes;
 *  - skeleton-crew's `events.db` is opened strictly read-only (WAL mode makes
 *    cross-process reads safe while the crew BEAM writes).
 *
 * Paths resolve from env overrides (tests use explicit paths instead) with the
 * same defaults as the Elixir reference.
 */

const home = os.homedir();

export const config = {
  storeDbPath: (): string =>
    process.env.BLACKBOX_STORE_DB ?? path.join(home, ".blackbox", "blackbox.db"),
  eventsDbPath: (): string =>
    process.env.BLACKBOX_EVENTS_DB ?? path.join(home, ".skeleton-crew", "events.db"),
  rulesPath: (): string =>
    process.env.BLACKBOX_RULES ?? path.join(home, ".blackbox", "rules.yaml"),
  sessionTagsPath: (): string =>
    process.env.BLACKBOX_SESSION_TAGS ?? path.join(home, ".blackbox", "session-tags.jsonl"),
  litellmLogPath: (): string =>
    process.env.BLACKBOX_LITELLM_LOG ?? path.join(home, ".omega", "blackbox-usage.jsonl"),
  claudeRoot: (): string =>
    process.env.BLACKBOX_CLAUDE_ROOT ?? path.join(home, ".claude", "projects"),
  codexRoot: (): string =>
    process.env.BLACKBOX_CODEX_ROOT ?? path.join(home, ".codex", "sessions"),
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
