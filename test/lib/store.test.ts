import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import path from "node:path";
import { tmpDir } from "../helpers/tmp";
import {
  SCHEMA_VERSION,
  countUsageEvents,
  getOffset,
  getSessionTags,
  insertAgentEvents,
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
  withStoreSnapshot,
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

  it("streamed-partial usage: the larger token count wins regardless of order", () => {
    withStore((db) => {
      // Claude Code can write an early transcript line with placeholder usage
      // (output_tokens: 1) and the real usage on a later line for the same
      // msgId:requestId. Token columns must converge on the larger value in
      // either arrival order.
      insertUsageEvents(db, [baseRow("st1", { output_tokens: 1, input_tokens: 3 })]);
      insertUsageEvents(db, [baseRow("st1", { output_tokens: 370, input_tokens: 12 })]);
      insertUsageEvents(db, [baseRow("st2", { output_tokens: 370, cache_read_tokens: 900 })]);
      insertUsageEvents(db, [baseRow("st2", { output_tokens: 1, cache_read_tokens: 0 })]);

      const rows = db
        .prepare(
          "SELECT dedup_key AS k, input_tokens AS i, output_tokens AS o, cache_read_tokens AS cr FROM usage_events WHERE dedup_key IN ('st1','st2') ORDER BY k",
        )
        .all() as { k: string; i: number; o: number; cr: number }[];
      expect(rows).toEqual([
        { k: "st1", i: 12, o: 370, cr: 10 },
        { k: "st2", i: 100, o: 370, cr: 900 },
      ]);
      expect(countUsageEvents(db)).toBe(2);
    }, dbPath);
  });

  it("a rescan fills in a model that was unknown at first ingest", () => {
    withStore((db) => {
      // Leading codex snapshots can be ingested before the rollout names its
      // model. A later pass knows it — and must be able to say so, without
      // ever overwriting a model that is already recorded.
      insertUsageEvents(db, [baseRow("mk1", { model: null })]);
      insertUsageEvents(db, [baseRow("mk1", { model: "gpt-5.5" })]);
      insertUsageEvents(db, [baseRow("mk1", { model: "something-else" })]);
      insertUsageEvents(db, [baseRow("mk1", { model: null })]);

      const row = db.prepare("SELECT model FROM usage_events WHERE dedup_key='mk1'").get();
      expect(row).toEqual({ model: "gpt-5.5" });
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
        session_at: "2026-07-01T00:00:00Z",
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
        session_at: "2026-07-02T00:00:00Z",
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

  it("subagent files of one session keep separate rows (PK includes file)", () => {
    withStore((db) => {
      // A Claude session's agent-*.jsonl subagent transcripts share the
      // parent sessionId AND (often) the same first model. Each file's counts
      // must survive independently — the pre-v8 PK collapsed them, silently
      // destroying whichever files were scanned first.
      const base = {
        source: "claude",
        session_id: "parent-sess",
        model: "claude-opus-4-8",
        turns: 1,
        tool_calls: 2,
        edits_wo_read: 1,
      };
      upsertSessionBehavior(db, { ...base, edits_total: 34, file: "/agent-a.jsonl" });
      upsertSessionBehavior(db, { ...base, edits_total: 22, file: "/agent-b.jsonl" });
      upsertSessionBehavior(db, { ...base, edits_total: 94, file: "/parent.jsonl" });

      const sum = db
        .prepare(
          "SELECT COUNT(*) AS n, SUM(edits_total) AS e FROM session_behavior WHERE session_id='parent-sess'",
        )
        .get() as { n: number; e: number };
      expect(sum).toEqual({ n: 3, e: 150 });
    }, dbPath);
  });

  it("tracks writes_new (file creations) separately from cold edits", () => {
    withStore((db) => {
      upsertSessionBehavior(db, {
        source: "claude",
        session_id: "sb-w",
        model: "claude-opus-5",
        edits_total: 10,
        edits_wo_read: 2,
        writes_new: 4,
        file: "/w.jsonl",
      });
      const row = db
        .prepare("SELECT writes_new AS w FROM session_behavior WHERE session_id='sb-w'")
        .get() as { w: number };
      expect(row.w).toBe(4);
    }, dbPath);
  });
});

describe("v8 migration (session_behavior per-file rows + proxy dedup)", () => {
  it("rebuilds a v7-shaped session_behavior and purges codex rows for litellm-served models", () => {
    // Build a v7-shaped store by hand: old session_behavior PK, a codex row
    // duplicating a litellm-served model, and a behavior cursor.
    const raw = new Database(dbPath);
    raw.exec(`
      CREATE TABLE session_behavior (
        source TEXT NOT NULL, session_id TEXT NOT NULL, model TEXT NOT NULL,
        last_ts TEXT, turns INTEGER DEFAULT 0, tool_calls INTEGER DEFAULT 0,
        edits_total INTEGER DEFAULT 0, edits_wo_read INTEGER DEFAULT 0, file TEXT,
        PRIMARY KEY (source, session_id, model)
      );
      INSERT INTO session_behavior VALUES ('claude','s1','opus',NULL,1,1,5,1,'/f.jsonl');
      CREATE TABLE usage_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, source TEXT, lane TEXT,
        agent TEXT, model TEXT, session_id TEXT, project TEXT,
        input_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0,
        cache_read_tokens INTEGER DEFAULT 0, cache_write_tokens INTEGER DEFAULT 0,
        reasoning_tokens INTEGER DEFAULT 0, cost_usd_reported REAL,
        work_ref TEXT, raw_ref TEXT, dedup_key TEXT UNIQUE
      );
      INSERT INTO usage_events (agent, model, dedup_key) VALUES
        ('codex',   'kimi-k3', 'codex:s:100'),
        ('litellm', 'kimi-k3', 'litellm:x1'),
        ('codex',   'gpt-5.5', 'codex:s2:100');
      CREATE TABLE usage_event_tags (event_id INTEGER, tag TEXT, PRIMARY KEY (event_id, tag));
      INSERT INTO usage_event_tags SELECT id, 'codex' FROM usage_events WHERE agent='codex';
      CREATE TABLE ingest_offsets (
        source TEXT, cursor_key TEXT, cursor_value TEXT, PRIMARY KEY (source, cursor_key)
      );
      INSERT INTO ingest_offsets VALUES ('claude','behavior:/f.jsonl','123'),
                                        ('claude','last_scan_at','2026');
      PRAGMA user_version = 7;
    `);
    raw.close();

    withStore((db) => {
      // session_behavior rebuilt empty with the new shape.
      expect(db.prepare("SELECT COUNT(*) AS n FROM session_behavior").get()).toEqual({ n: 0 });
      const cols = (db.prepare("PRAGMA table_info(session_behavior)").all() as {
        name: string;
      }[]).map((c) => c.name);
      expect(cols).toContain("writes_new");

      // The codex duplicate of a litellm-served model is gone. (v9 runs on
      // the same open and purges the remaining codex rows for re-derivation,
      // so only the litellm row survives a v7→v9 upgrade.)
      const models = db
        .prepare("SELECT agent, model FROM usage_events ORDER BY agent, model")
        .all();
      expect(models).toEqual([{ agent: "litellm", model: "kimi-k3" }]);
      expect(db.prepare("SELECT COUNT(*) AS n FROM usage_event_tags").get()).toEqual({ n: 0 });

      // behavior cursors cleared so the next scan rebuilds; scan stamp kept.
      const cursors = (
        db
          .prepare("SELECT cursor_key AS k FROM ingest_offsets WHERE source != '_migrations'")
          .all() as { k: string }[]
      ).map((r) => r.k);
      expect(cursors).toEqual(["last_scan_at"]);
    }, dbPath);
  });
});

describe("v10 migration (re-derive behavior under tool_result ground truth)", () => {
  it("clears behavior cursors and rows so the corrected rules take effect", () => {
    const raw = new Database(dbPath);
    raw.exec(`
      CREATE TABLE session_behavior (
        source TEXT NOT NULL, session_id TEXT NOT NULL, model TEXT NOT NULL,
        session_at TEXT, turns INTEGER DEFAULT 0, tool_calls INTEGER DEFAULT 0,
        edits_total INTEGER DEFAULT 0, edits_wo_read INTEGER DEFAULT 0,
        writes_new INTEGER DEFAULT 0, file TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (source, session_id, model, file)
      );
      INSERT INTO session_behavior (source, session_id, model, edits_total, file)
        VALUES ('claude','s1','opus',5,'/f.jsonl');
      CREATE TABLE ingest_offsets (
        source TEXT, cursor_key TEXT, cursor_value TEXT, PRIMARY KEY (source, cursor_key)
      );
      INSERT INTO ingest_offsets VALUES
        ('claude','behavior:/f.jsonl','123'),
        ('claude','last_scan_at','2026'),
        ('claude','/some/transcript.jsonl','999'),
        -- v9 already ran to completion on this store, so ONLY a v10 can
        -- trigger the re-derive.
        ('_migrations','v9_codex_rederive','2026-08-06T00:00:00Z');
      CREATE TABLE usage_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, source TEXT, lane TEXT,
        agent TEXT, model TEXT, session_id TEXT, project TEXT,
        input_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0,
        cache_read_tokens INTEGER DEFAULT 0, cache_write_tokens INTEGER DEFAULT 0,
        cache_write_1h_tokens INTEGER DEFAULT 0,
        reasoning_tokens INTEGER DEFAULT 0, cost_usd_reported REAL,
        work_ref TEXT, raw_ref TEXT, cwd TEXT, thinking_chars INTEGER,
        thinking_turns INTEGER, requested_effort TEXT, dedup_key TEXT UNIQUE
      );
      INSERT INTO usage_events (agent, model, dedup_key) VALUES ('codex','gpt-5.5','keep-me');
      PRAGMA user_version = 9;
    `);
    raw.close();

    withStore((db) => {
      // Counts derived under the pre-tool_result rules are wrong (errored
      // edits counted, overwrites miscounted as creations) and cannot be
      // patched in place — the files must be re-parsed.
      expect(db.prepare("SELECT COUNT(*) AS n FROM session_behavior").get()).toEqual({ n: 0 });
      const cursors = (
        db
          .prepare("SELECT cursor_key AS k FROM ingest_offsets WHERE source != '_migrations' ORDER BY k")
          .all() as { k: string }[]
      ).map((r) => r.k);
      // usage cursors and the scan stamp survive — only behavior re-derives.
      expect(cursors).toEqual(["/some/transcript.jsonl", "last_scan_at"]);
      // v10 must NOT re-purge codex the way v9 did — that work is done.
      expect(db.prepare("SELECT COUNT(*) AS n FROM usage_events").get()).toEqual({ n: 1 });
    }, dbPath);
  });
});

describe("v9 migration (re-derive codex + behavior under corrected semantics)", () => {
  it("purges codex usage and the cursors that would block a rebuild", () => {
    const raw = new Database(dbPath);
    raw.exec(`
      CREATE TABLE usage_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, source TEXT, lane TEXT,
        agent TEXT, model TEXT, session_id TEXT, project TEXT,
        input_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0,
        cache_read_tokens INTEGER DEFAULT 0, cache_write_tokens INTEGER DEFAULT 0,
        cache_write_1h_tokens INTEGER DEFAULT 0,
        reasoning_tokens INTEGER DEFAULT 0, cost_usd_reported REAL,
        work_ref TEXT, raw_ref TEXT, cwd TEXT, thinking_chars INTEGER,
        thinking_turns INTEGER, requested_effort TEXT, dedup_key TEXT UNIQUE
      );
      INSERT INTO usage_events (agent, model, output_tokens, reasoning_tokens, dedup_key) VALUES
        ('codex',       'gpt-5.5',        300, 50, 'codex:s1:1000'),
        ('claude-code', 'claude-opus-5',  300,  0, 'claude:m1:r1');
      CREATE TABLE usage_event_tags (event_id INTEGER, tag TEXT, PRIMARY KEY (event_id, tag));
      INSERT INTO usage_event_tags SELECT id, 'codex' FROM usage_events WHERE agent='codex';
      CREATE TABLE session_behavior (
        source TEXT NOT NULL, session_id TEXT NOT NULL, model TEXT NOT NULL,
        session_at TEXT, turns INTEGER DEFAULT 0, tool_calls INTEGER DEFAULT 0,
        edits_total INTEGER DEFAULT 0, edits_wo_read INTEGER DEFAULT 0,
        writes_new INTEGER DEFAULT 0, file TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (source, session_id, model, file)
      );
      INSERT INTO session_behavior (source, session_id, model, edits_total, file)
        VALUES ('claude','s1','opus',5,'/f.jsonl');
      CREATE TABLE ingest_offsets (
        source TEXT, cursor_key TEXT, cursor_value TEXT, PRIMARY KEY (source, cursor_key)
      );
      INSERT INTO ingest_offsets VALUES
        ('codex','019abc','800,0,300,50'),
        ('codex','last_scan_at','2026'),
        ('claude','behavior:/f.jsonl','123'),
        ('claude','last_scan_at','2026');
      PRAGMA user_version = 8;
    `);
    raw.close();

    withStore((db) => {
      // Every codex row was stored with reasoning double-counted, and the
      // MAX() conflict clause means a rescan can no longer walk those numbers
      // back — they have to go so the rollouts can re-derive them.
      const rows = db.prepare("SELECT agent FROM usage_events").all();
      expect(rows).toEqual([{ agent: "claude-code" }]);
      expect(db.prepare("SELECT COUNT(*) AS n FROM usage_event_tags").get()).toEqual({ n: 0 });

      // Cursors that would make the rebuild a no-op are gone; other adapters
      // and the scan stamps are untouched.
      const cursors = (
        db
          .prepare(
            "SELECT source, cursor_key AS k FROM ingest_offsets WHERE source != '_migrations' ORDER BY source, k",
          )
          .all() as { source: string; k: string }[]
      ).map((r) => `${r.source}:${r.k}`);
      expect(cursors).toEqual(["claude:last_scan_at", "codex:last_scan_at"]);

      // Behavior is re-derived too, so writes_new stops reading zero.
      expect(db.prepare("SELECT COUNT(*) AS n FROM session_behavior").get()).toEqual({ n: 0 });
    }, dbPath);

    // Idempotent: a second open must not purge again (the sentinel says done).
    withStore((db) => {
      insertUsageEvents(db, [baseRow("fresh-codex", { agent: "codex" })]);
    }, dbPath);
    withStore((db) => {
      expect(
        db.prepare("SELECT COUNT(*) AS n FROM usage_events WHERE agent='codex'").get(),
      ).toEqual({ n: 1 });
    }, dbPath);
  });

  it("self-heals a db stamped v9 that never got the rename (live-reload race)", () => {
    const raw = new Database(dbPath);
    raw.exec(`
      CREATE TABLE session_behavior (
        source TEXT NOT NULL, session_id TEXT NOT NULL, model TEXT NOT NULL,
        last_ts TEXT, turns INTEGER DEFAULT 0, tool_calls INTEGER DEFAULT 0,
        edits_total INTEGER DEFAULT 0, edits_wo_read INTEGER DEFAULT 0,
        writes_new INTEGER DEFAULT 0, file TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (source, session_id, model, file)
      );
      PRAGMA user_version = 9;
    `);
    raw.close();

    withStore((db) => {
      const cols = (db.prepare("PRAGMA table_info(session_behavior)").all() as {
        name: string;
      }[]).map((c) => c.name);
      expect(cols).toContain("session_at");
      expect(cols).not.toContain("last_ts");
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
      expect(rates.get("opus")?.[0].output_per_m).toBe(25);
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

describe("v12 migration (agent_events)", () => {
  const row = (over: Partial<Parameters<typeof insertAgentEvents>[1][number]> = {}) => ({
    ts: "2026-08-08T10:00:00Z",
    ms: 1786000000000,
    provider: "claude",
    session_id: "s1",
    event: "PostToolUse",
    dedup_key: "agent-events:aaa",
    ...over,
  });

  it("stores raw and derived columns, defaulting agent_id to main", () => {
    const t = tmpDir("v12-fresh");
    const dbPath = path.join(t.dir, "store.db");
    withStore((db) => {
      insertAgentEvents(db, [
        row({ tool: "Bash", state: "success", activity: "test", success: true, cwd: "/p" }),
      ]);
      const got = db.prepare("SELECT * FROM agent_events").get() as Record<string, unknown>;
      expect(got.agent_id).toBe("main");
      expect(got.tool).toBe("Bash");
      expect(got.activity).toBe("test");
      expect(got.success).toBe(1); // stored as INTEGER, not a JS boolean
    }, dbPath);
    t.cleanup();
  });

  it("keeps an unknown outcome NULL rather than calling it a failure", () => {
    const t = tmpDir("v12-null");
    const dbPath = path.join(t.dir, "store.db");
    withStore((db) => {
      insertAgentEvents(db, [row({ success: null }), row({ dedup_key: "b", success: false })]);
      const rows = db
        .prepare("SELECT success FROM agent_events ORDER BY id")
        .all() as { success: number | null }[];
      expect(rows[0].success).toBeNull();
      expect(rows[1].success).toBe(0);
    }, dbPath);
    t.cleanup();
  });

  it("dedups on dedup_key so a --full rescan replays harmlessly", () => {
    const t = tmpDir("v12-dedup");
    const dbPath = path.join(t.dir, "store.db");
    withStore((db) => {
      expect(insertAgentEvents(db, [row(), row()])).toBe(1);
      expect(insertAgentEvents(db, [row()])).toBe(0);
      expect(insertAgentEvents(db, [row({ dedup_key: "agent-events:bbb" })])).toBe(1);
    }, dbPath);
    t.cleanup();
  });

  it("a v11-stamped db without the table self-heals on open", () => {
    const t = tmpDir("v12-heal");
    const dbPath = path.join(t.dir, "store.db");
    const raw = new Database(dbPath);
    raw.pragma("user_version = 11");
    raw.close();
    withStore((db) => {
      expect(schemaVersion(db)).toBe(SCHEMA_VERSION);
      expect(insertAgentEvents(db, [row()])).toBe(1);
    }, dbPath);
    t.cleanup();
  });
});

describe("withStoreSnapshot", () => {
  it("pins one view of the data across every read inside it", () => {
    withStore((db) => {
      insertUsageEvents(db, [baseRow("snap-1")]);
    }, dbPath);

    const counts = withStoreSnapshot(() => {
      const before = withStore((db) => countUsageEvents(db), dbPath);
      // A concurrent writer commits mid-assembly, exactly as the background
      // scanner does while a page renders. The snapshot must not see it, or
      // the KPI row and the chart below it read different databases.
      const other = new Database(dbPath);
      other.prepare("INSERT INTO usage_events (dedup_key) VALUES ('racer')").run();
      other.close();
      const after = withStore((db) => countUsageEvents(db), dbPath);
      return { before, after };
    }, dbPath);

    expect(counts.before).toBe(counts.after);
    // ...and the write is visible once the snapshot closes.
    expect(withStore((db) => countUsageEvents(db), dbPath)).toBe(counts.before + 1);
  });

  it("nested withStore calls share the outer connection", () => {
    withStore((outer) => {
      withStore((inner) => {
        expect(inner).toBe(outer);
      }, dbPath);
      // the nested call must not have closed it
      expect(() => countUsageEvents(outer)).not.toThrow();
    }, dbPath);
  });
});
