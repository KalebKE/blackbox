import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import path from "node:path";
import { tmpDir } from "../helpers/tmp";
import {
  SCHEMA_VERSION,
  countUsageEvents,
  getOffset,
  getSessionTags,
  insertRepoEvent,
  insertUsageEvents,
  repoEvents,
  offsetsFor,
  putOffset,
  schemaVersion,
  upsertModelRate,
  allModelRates,
  upsertSessionBehavior,
  upsertSessionTags,
  upsertWorkUnit,
  withStore,
  type UsageEventRow,
} from "@/lib/store";

let tmp: { dir: string; cleanup: () => void };
let dbPath: string;

beforeEach(() => {
  tmp = tmpDir("store");
  dbPath = path.join(tmp.dir, "store.db");
});

afterEach(() => tmp.cleanup());

function baseRow(dedup: string, extra: Partial<UsageEventRow> = {}): UsageEventRow {
  return {
    ts: "2026-07-01T00:00:00Z",
    source: "claude",
    lane: "interactive",
    agent: "claude-code",
    model: "claude-opus-4-8",
    session_id: "s1",
    project: "blackbox",
    input_tokens: 100,
    output_tokens: 50,
    cache_read_tokens: 10,
    cache_write_tokens: 5,
    reasoning_tokens: 0,
    cost_usd_reported: null,
    work_ref: null,
    raw_ref: "file:1",
    dedup_key: dedup,
    ...extra,
  };
}

describe("schema", () => {
  it("fresh store opens at v3 with telemetry columns + session_behavior", () => {
    withStore((db) => {
      expect(schemaVersion(db)).toBe(SCHEMA_VERSION);

      const cols = (db.prepare("PRAGMA table_info(usage_events)").all() as { name: string }[]).map(
        (c) => c.name,
      );
      expect(cols).toContain("thinking_chars");
      expect(cols).toContain("thinking_turns");
      expect(cols).toContain("requested_effort");
      expect(cols).toContain("cwd");

      const tables = (
        db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as {
          name: string;
        }[]
      ).map((t) => t.name);
      expect(tables).toContain("session_behavior");
      expect(tables).toContain("usage_event_tags");
    }, dbPath);
  });

  it("a v2-shaped db migrates forward to v3 preserving rows", () => {
    const db = new Database(dbPath);
    db.exec(`CREATE TABLE usage_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT, source TEXT, lane TEXT, agent TEXT, model TEXT,
      session_id TEXT, project TEXT,
      input_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0,
      cache_read_tokens INTEGER DEFAULT 0, cache_write_tokens INTEGER DEFAULT 0,
      reasoning_tokens INTEGER DEFAULT 0, cost_usd_reported REAL,
      work_ref TEXT, raw_ref TEXT, cwd TEXT, dedup_key TEXT UNIQUE
    )`);
    db.prepare(
      "INSERT INTO usage_events (model, input_tokens, dedup_key) VALUES (?,?,?)",
    ).run("claude-opus-4-8", 42, "keep-me");
    db.pragma("user_version = 2");
    db.close();

    withStore((s) => {
      expect(schemaVersion(s)).toBe(SCHEMA_VERSION);
      const row = s
        .prepare("SELECT model, input_tokens AS n FROM usage_events WHERE dedup_key='keep-me'")
        .get() as { model: string; n: number };
      expect(row.model).toBe("claude-opus-4-8");
      expect(row.n).toBe(42);
    }, dbPath);
  });

  it("self-heals a db stamped v3 without the v3 DDL (live-reload race)", () => {
    const db = new Database(dbPath);
    db.exec(`CREATE TABLE usage_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT, source TEXT, lane TEXT, agent TEXT, model TEXT,
      session_id TEXT, project TEXT,
      input_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0,
      cache_read_tokens INTEGER DEFAULT 0, cache_write_tokens INTEGER DEFAULT 0,
      reasoning_tokens INTEGER DEFAULT 0, cost_usd_reported REAL,
      work_ref TEXT, raw_ref TEXT, cwd TEXT, dedup_key TEXT UNIQUE
    )`);
    db.pragma("user_version = 3"); // stamped, but no v3 columns/tables
    db.close();

    withStore((s) => {
      const cols = (s.prepare("PRAGMA table_info(usage_events)").all() as { name: string }[]).map(
        (c) => c.name,
      );
      expect(cols).toContain("thinking_chars");
      const tables = (
        s.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]
      ).map((t) => t.name);
      expect(tables).toContain("session_behavior");
    }, dbPath);
  });

  it("v1→v2 migration backfills tags from lanes", () => {
    const db = new Database(dbPath);
    db.exec(`CREATE TABLE usage_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT, source TEXT, lane TEXT, agent TEXT, model TEXT,
      session_id TEXT, project TEXT,
      input_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0,
      cache_read_tokens INTEGER DEFAULT 0, cache_write_tokens INTEGER DEFAULT 0,
      reasoning_tokens INTEGER DEFAULT 0, cost_usd_reported REAL,
      work_ref TEXT, raw_ref TEXT, dedup_key TEXT UNIQUE
    )`);
    const ins = db.prepare(
      "INSERT INTO usage_events (lane, dedup_key) VALUES (?,?)",
    );
    ins.run("pipeline", "d1");
    ins.run("oversight", "d2");
    ins.run("interactive", "d3");
    db.close();

    withStore((s) => {
      const tags = (
        s
          .prepare(
            "SELECT t.tag AS tag FROM usage_event_tags t JOIN usage_events e ON e.id=t.event_id ORDER BY e.dedup_key",
          )
          .all() as { tag: string }[]
      ).map((r) => r.tag);
      expect(tags).toEqual(["skeleton-crew", "oversight", "interactive"]);
    }, dbPath);
  });
});

describe("insertUsageEvents", () => {
  it("inserts new rows, dedups, and restamps v3 columns on conflict", () => {
    withStore((db) => {
      expect(insertUsageEvents(db, [baseRow("dk1")])).toBe(1);

      // Re-insert same dedup_key with thinking data → 0 new, cols restamped.
      expect(
        insertUsageEvents(db, [baseRow("dk1", { thinking_chars: 500, thinking_turns: 1 })]),
      ).toBe(0);
      expect(countUsageEvents(db)).toBe(1);

      const row = db
        .prepare("SELECT thinking_chars AS c, thinking_turns AS t FROM usage_events")
        .get() as { c: number; t: number };
      expect(row).toEqual({ c: 500, t: 1 });

      // A new dedup_key counts and writes its tags.
      expect(insertUsageEvents(db, [baseRow("dk2", { tags: ["hotfix"] })])).toBe(1);
      const tags = (
        db
          .prepare(
            "SELECT t.tag AS tag FROM usage_event_tags t JOIN usage_events e ON e.id=t.event_id WHERE e.dedup_key='dk2'",
          )
          .all() as { tag: string }[]
      ).map((r) => r.tag);
      expect(tags).toEqual(["hotfix"]);
    }, dbPath);
  });

  it("split-line messages: thinking survives regardless of line order", () => {
    withStore((db) => {
      // Thinking line first, continuation (0/0) second — must keep 500/1.
      insertUsageEvents(db, [baseRow("sp1", { thinking_chars: 500, thinking_turns: 1 })]);
      insertUsageEvents(db, [baseRow("sp1", { thinking_chars: 0, thinking_turns: 0 })]);
      // Continuation first, thinking second — must also end at 300/1.
      insertUsageEvents(db, [baseRow("sp2", { thinking_chars: 0, thinking_turns: 0 })]);
      insertUsageEvents(db, [baseRow("sp2", { thinking_chars: 300, thinking_turns: 1 })]);

      const rows = db
        .prepare(
          "SELECT dedup_key AS k, thinking_chars AS c, thinking_turns AS t FROM usage_events ORDER BY k",
        )
        .all() as { k: string; c: number; t: number }[];
      expect(rows).toEqual([
        { k: "sp1", c: 500, t: 1 },
        { k: "sp2", c: 300, t: 1 },
      ]);
    }, dbPath);
  });

  it("conflict-update never clobbers an existing value with null", () => {
    withStore((db) => {
      insertUsageEvents(db, [baseRow("dk3", { requested_effort: "xhigh" })]);
      insertUsageEvents(db, [baseRow("dk3")]);
      const row = db.prepare("SELECT requested_effort AS e FROM usage_events").get() as {
        e: string;
      };
      expect(row.e).toBe("xhigh");
    }, dbPath);
  });

  it("restamps cwd onto pre-v2 rows on conflict (repo tags need the fact)", () => {
    withStore((db) => {
      insertUsageEvents(db, [baseRow("dk5", { cwd: null })]);
      insertUsageEvents(db, [baseRow("dk5", { cwd: "/Users/k/Projects/foo" })]);
      insertUsageEvents(db, [baseRow("dk5", { cwd: null })]); // never clobbers back
      const row = db.prepare("SELECT cwd FROM usage_events WHERE dedup_key='dk5'").get() as {
        cwd: string;
      };
      expect(row.cwd).toBe("/Users/k/Projects/foo");
      expect(countUsageEvents(db)).toBe(1);
    }, dbPath);
  });

  it("dedup no-op does not re-tag (retag is the deliberate path)", () => {
    withStore((db) => {
      insertUsageEvents(db, [baseRow("dk4", { tags: ["a"] })]);
      insertUsageEvents(db, [baseRow("dk4", { tags: ["b"] })]);
      const tags = (db.prepare("SELECT tag FROM usage_event_tags").all() as { tag: string }[]).map(
        (r) => r.tag,
      );
      expect(tags).toEqual(["a"]);
    }, dbPath);
  });
});

describe("session_behavior", () => {
  it("upsert replaces counts on conflict", () => {
    withStore((db) => {
      upsertSessionBehavior(db, {
        source: "claude",
        session_id: "sb1",
        model: "claude-opus-4-8",
        last_ts: "2026-07-01T00:00:00Z",
        turns: 5,
        tool_calls: 10,
        edits_total: 3,
        edits_wo_read: 1,
        file: "/f.jsonl",
      });
      upsertSessionBehavior(db, {
        source: "claude",
        session_id: "sb1",
        model: "claude-opus-4-8",
        last_ts: "2026-07-02T00:00:00Z",
        turns: 8,
        tool_calls: 20,
        edits_total: 6,
        edits_wo_read: 2,
        file: "/f.jsonl",
      });

      const rows = db.prepare("SELECT * FROM session_behavior").all() as Record<
        string,
        unknown
      >[];
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ turns: 8, tool_calls: 20, edits_total: 6, edits_wo_read: 2 });
    }, dbPath);
  });
});

describe("work_units / rates / offsets / session_tags", () => {
  it("work unit upsert is keyed on (source, ref) and writes tags", () => {
    withStore((db) => {
      upsertWorkUnit(db, {
        source: "skeleton-crew",
        ref: "bf1",
        points: 3,
        points_method: "label",
        delivered_at: "2026-07-01T00:00:00Z",
        tags: ["skeleton-crew"],
      });
      upsertWorkUnit(db, {
        source: "skeleton-crew",
        ref: "bf1",
        points: 5,
        points_method: "explicit",
        delivered_at: "2026-07-01T00:00:00Z",
      });

      const rows = db.prepare("SELECT points AS p FROM work_units").all() as { p: number }[];
      expect(rows).toEqual([{ p: 5 }]);
    }, dbPath);
  });

  it("model rates round-trip", () => {
    withStore((db) => {
      upsertModelRate(db, {
        model: "opus",
        input_per_m: 5,
        output_per_m: 25,
        cache_read_per_m: 0.5,
        cache_write_per_m: 6.25,
      });
      const rates = allModelRates(db);
      expect(rates.get("opus")?.output_per_m).toBe(25);
    }, dbPath);
  });

  it("offsets round-trip", () => {
    withStore((db) => {
      expect(getOffset(db, "claude", "k")).toBeNull();
      putOffset(db, "claude", "k", 42);
      expect(getOffset(db, "claude", "k")).toBe("42");
      putOffset(db, "claude", "k2", "v2");
      expect(offsetsFor(db, "claude").size).toBe(2);
    }, dbPath);
  });

  it("session tags round-trip; missing → null", () => {
    withStore((db) => {
      expect(getSessionTags(db, "claude", "s9")).toBeNull();
      upsertSessionTags(db, "claude", "s9", ["oncall", "billfold"]);
      expect(getSessionTags(db, "claude", "s9")).toEqual(["oncall", "billfold"]);
      expect(getSessionTags(db, null, "s9")).toBeNull();
    }, dbPath);
  });
});

describe("v5 migration (points_method CHECK widening)", () => {
  it("rebuilds a pre-v5 work_units table preserving rows and ids", () => {
    const t = tmpDir("v5");
    const dbPath = path.join(t.dir, "store.db");
    const raw = new Database(dbPath);
    raw.exec(`
      CREATE TABLE work_units (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source TEXT, project TEXT, ref TEXT, title TEXT,
        points REAL,
        points_method TEXT CHECK (points_method IN ('explicit','label','estimated')),
        started_at TEXT, delivered_at TEXT, diff_stats_json TEXT,
        task_type TEXT, rework_ref TEXT, judged_json TEXT,
        UNIQUE(source, ref)
      );
      INSERT INTO work_units (id, source, ref, points, points_method, task_type)
        VALUES (7, 'git', 'r@abc', 3, 'estimated', 'feat');
    `);
    raw.pragma("user_version = 4");
    raw.close();

    withStore((db) => {
      // old row survived with its id; new methods are now insertable
      const row = db.prepare("SELECT id, points, points_method, task_type FROM work_units").get() as Record<string, unknown>;
      expect(row).toEqual({ id: 7, points: 3, points_method: "estimated", task_type: "feat" });
      db.prepare(
        "INSERT INTO work_units (source, ref, points, points_method) VALUES ('git', 'r@def', 1, 'constant'), ('git', 'r@ghi', 0, 'none')",
      ).run();
      expect((db.prepare("SELECT COUNT(*) c FROM work_units").get() as { c: number }).c).toBe(3);
    }, dbPath);
  });
});

describe("v6 migration (repo_events)", () => {
  it("fresh store has repo_events; insert is idempotent on (kind, ref)", () => {
    const t = tmpDir("v6-fresh");
    const dbPath = path.join(t.dir, "store.db");
    withStore((db) => {
      insertRepoEvent(db, { repo: "proj", kind: "rules-promoted", ref: "proj@abc", at: "2026-07-01T00:00:00Z" });
      insertRepoEvent(db, { repo: "proj", kind: "rules-promoted", ref: "proj@abc", at: "2026-07-02T00:00:00Z" });
      const rows = repoEvents(db, "rules-promoted");
      expect(rows).toHaveLength(1);
      expect(rows[0].at).toBe("2026-07-01T00:00:00Z");
    }, dbPath);
    t.cleanup();
  });

  it("a v5-stamped db without the table self-heals on open", () => {
    const t = tmpDir("v6-heal");
    const dbPath = path.join(t.dir, "store.db");
    const raw = new Database(dbPath);
    raw.pragma("user_version = 5");
    raw.close();
    withStore((db) => {
      expect(schemaVersion(db)).toBe(SCHEMA_VERSION);
      insertRepoEvent(db, { repo: "r", kind: "rules-promoted", ref: "r@1", at: "2026-07-01T00:00:00Z" });
      expect(repoEvents(db)).toHaveLength(1);
    }, dbPath);
    t.cleanup();
  });
});
