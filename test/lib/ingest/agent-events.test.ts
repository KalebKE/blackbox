import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { tmpDir } from "../../helpers/tmp";
import { scan, toRow } from "@/lib/ingest/agent-events";
import { getOffset, withStore } from "@/lib/store";

let tmp: { dir: string; cleanup: () => void };
let jsonl: string;
let dbPath: string;

beforeEach(() => {
  tmp = tmpDir("agent-events");
  jsonl = path.join(tmp.dir, "agent-events.jsonl");
  dbPath = path.join(tmp.dir, "store.db");
});

afterEach(() => tmp.cleanup());

let seq = 0;
function line(over: Record<string, unknown> = {}): string {
  seq += 1;
  return (
    JSON.stringify({
      v: 1,
      id: `id-${seq}`,
      provider: "claude",
      session_id: "s1",
      agent_id: "main",
      event: "PostToolUse",
      tool: "Bash",
      state: "success",
      activity: "test",
      success: true,
      ms: 1786000000000 + seq,
      ts: "2026-08-08T10:00:00Z",
      cwd: "/proj",
      ...over,
    }) + "\n"
  );
}

function rows(): Record<string, unknown>[] {
  return withStore(
    (db) => db.prepare("SELECT * FROM agent_events ORDER BY id").all() as Record<string, unknown>[],
    dbPath,
  );
}

describe("agent-events scanner", () => {
  it("ingests hook lines into agent_events", () => {
    fs.writeFileSync(jsonl, line() + line({ event: "Stop", state: "idle", tool: undefined }));
    expect(scan({ path: jsonl, storePath: dbPath }).count).toBe(2);
    const got = rows();
    expect(got).toHaveLength(2);
    expect(got[0].activity).toBe("test");
    expect(got[1].tool).toBeNull();
  });

  it("is incremental: a second pass only reads what was appended", () => {
    fs.writeFileSync(jsonl, line());
    expect(scan({ path: jsonl, storePath: dbPath }).count).toBe(1);
    expect(scan({ path: jsonl, storePath: dbPath }).count).toBe(0);
    fs.appendFileSync(jsonl, line());
    expect(scan({ path: jsonl, storePath: dbPath }).count).toBe(1);
    expect(rows()).toHaveLength(2);
  });

  it("a --full rescan re-reads the file without duplicating rows", () => {
    fs.writeFileSync(jsonl, line() + line());
    scan({ path: jsonl, storePath: dbPath });
    expect(scan({ path: jsonl, storePath: dbPath, full: true }).count).toBe(0);
    expect(rows()).toHaveLength(2);
  });

  it("never consumes a half-written trailing line", () => {
    // The emitter appends atomically, but a scan can still land mid-append.
    fs.writeFileSync(jsonl, line() + '{"v":1,"id":"partial"');
    expect(scan({ path: jsonl, storePath: dbPath }).count).toBe(1);
    fs.appendFileSync(jsonl, ',"provider":"claude","session_id":"s1","event":"Stop","ts":"2026-08-08T10:00:01Z"}\n');
    expect(scan({ path: jsonl, storePath: dbPath }).count).toBe(1);
    expect(rows()).toHaveLength(2);
  });

  it("skips junk and unknown protocol versions rather than failing the pass", () => {
    fs.writeFileSync(
      jsonl,
      "not json\n" + JSON.stringify({ v: 2, id: "x" }) + "\n" + line(),
    );
    expect(scan({ path: jsonl, storePath: dbPath }).count).toBe(1);
    // The cursor still advances past the junk — it is never re-read.
    const offset = withStore((db) => getOffset(db, "agent-events", jsonl), dbPath);
    expect(Number(offset)).toBe(fs.statSync(jsonl).size);
  });

  it("shrugs when no hooks are installed", () => {
    expect(scan({ path: path.join(tmp.dir, "absent.jsonl"), storePath: dbPath }).count).toBe(0);
  });

  it("stamps last_scan_at so the coverage chip goes live", () => {
    fs.writeFileSync(jsonl, line());
    scan({ path: jsonl, storePath: dbPath });
    const stamp = withStore((db) => getOffset(db, "agent-events", "last_scan_at"), dbPath);
    expect(typeof stamp).toBe("string");
  });
});

describe("toRow", () => {
  it("requires the identifying fields", () => {
    expect(toRow(JSON.stringify({ v: 1, provider: "claude", event: "Stop" }))).toBeNull();
    expect(toRow(JSON.stringify({ v: 1, session_id: "s", event: "Stop", ts: "t" }))).toBeNull();
  });

  it("falls back to a content hash when a line carries no id", () => {
    const l = JSON.stringify({
      v: 1,
      provider: "claude",
      session_id: "s1",
      event: "Stop",
      ts: "2026-08-08T10:00:00Z",
    });
    const a = toRow(l)!;
    const b = toRow(l)!;
    expect(a.dedup_key).toBe(b.dedup_key); // stable across rescans
    expect(a.dedup_key).toMatch(/^agent-events:[0-9a-f]{32}$/);
  });

  it("defaults agent_id and keeps an unknown success NULL", () => {
    const r = toRow(
      JSON.stringify({
        v: 1,
        id: "z",
        provider: "codex",
        session_id: "s1",
        event: "PostToolUse",
        ts: "2026-08-08T10:00:00Z",
      }),
    )!;
    expect(r.agent_id).toBe("main");
    expect(r.success).toBeNull();
  });
});
