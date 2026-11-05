import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { tmpDir } from "../../helpers/tmp";
import { scan } from "@/lib/ingest/claude";
import { countUsageEvents, getOffset, upsertSessionTags, withStore } from "@/lib/store";
import { clearCache } from "@/lib/tags";
import { clearRepoTagCache } from "@/lib/repo-tags";

let tmp: { dir: string; cleanup: () => void };
let store: string;
let root: string;

const NO_REPOS = process.env.BLACKBOX_REPOS;

function writeRepoAliases(dir: string): void {
  const p = path.join(dir, "repos.yaml");
  fs.writeFileSync(p, "tag_aliases:\n  billfold: billfold-backend\n");
  process.env.BLACKBOX_REPOS = p;
  clearRepoTagCache();
}

beforeEach(() => {
  tmp = tmpDir("claude-scan");
  store = path.join(tmp.dir, "store.db");
  root = path.join(tmp.dir, "projects");
  fs.mkdirSync(path.join(root, "p"), { recursive: true });
  clearCache();
});

afterEach(() => {
  process.env.BLACKBOX_REPOS = NO_REPOS;
  clearRepoTagCache();
  tmp.cleanup();
  clearCache();
});

function assistantMsg(
  cwd: string,
  msgId: string,
  reqId: string,
  model: string,
  usage: Record<string, number>,
  content?: unknown[],
  effort?: string,
): object {
  return {
    type: "assistant",
    cwd,
    requestId: reqId,
    timestamp: "2026-07-01T12:00:00.000Z",
    sessionId: "sess-1",
    ...(effort ? { effort } : {}),
    message: { id: msgId, model, usage, ...(content ? { content } : {}) },
  };
}

function writeJsonl(rel: string, lines: object[]): string {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return p;
}

const crewCwd = path.join(os.homedir(), ".skeleton-crew/worktrees/billfold/bf1v2-auto-implementing");

describe("claude scanner", () => {
  it('ingests across bounded batches and resumes a trailing partial record without duplication',()=>{
    const first=assistantMsg('/p/foo','large','r-large','claude-opus-4-8',{input_tokens:10,output_tokens:3},[{type:'text',text:'x'.repeat(9*1024*1024)+'é'}]);
    const second=JSON.stringify(assistantMsg('/p/foo','second','r-second','claude-opus-4-8',{input_tokens:20}));
    const file=writeJsonl('p/large.jsonl',[first]);const completeSize=fs.statSync(file).size;
    fs.appendFileSync(file,second.slice(0,-2));
    expect(scan({storePath:store,root}).count).toBe(1);
    withStore(db=>expect(Number(getOffset(db,'claude',file))).toBe(completeSize),store);
    fs.appendFileSync(file,second.slice(-2)+'\n');expect(scan({storePath:store,root}).count).toBe(1);
    expect(scan({storePath:store,root}).count).toBe(0);
    withStore(db=>expect(countUsageEvents(db)).toBe(2),store);
  });
  it("records the requested effort, so Claude arms are not all one bucket", () => {
    // Claude Code puts `effort` at the top level of every assistant record,
    // alongside the usage it is billed for — 2,816 of them in one real
    // transcript. Only the codex scanner read it, so every Claude model
    // collapsed to a single "—" arm and no per-effort comparison was possible
    // for the harness doing most of the work.
    writeJsonl("p/effort.jsonl", [
      assistantMsg(crewCwd, "m-eff", "r-eff", "claude-opus-5", { input_tokens: 10 }, undefined, "high"),
      assistantMsg(crewCwd, "m-non", "r-non", "claude-opus-5", { input_tokens: 10 }),
    ]);
    scan({ root, storePath: store });

    const rows = withStore(
      (db) =>
        db
          .prepare("SELECT dedup_key, requested_effort FROM usage_events ORDER BY dedup_key")
          .all() as { dedup_key: string; requested_effort: string | null }[],
      store,
    );
    const withEffort = rows.find((r) => r.dedup_key.includes("m-eff"))!;
    const without = rows.find((r) => r.dedup_key.includes("m-non"))!;
    expect(withEffort.requested_effort).toBe("high");
    // A record that reports none stays null rather than being invented.
    expect(without.requested_effort).toBeNull();
  });

  it("records the 1h slice of cache creation, keeping cache_write as the total", () => {
    writeJsonl("p/ttl.jsonl", [
      assistantMsg(crewCwd, "m1", "r1", "claude-opus-5", {
        input_tokens: 10,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 1000,
        output_tokens: 5,
        // the breakdown Anthropic actually emits
        cache_creation: { ephemeral_1h_input_tokens: 900, ephemeral_5m_input_tokens: 100 },
      } as unknown as Record<string, number>),
    ]);
    scan({ storePath: store, root, full: true });
    withStore((db) => {
      const row = db
        .prepare("SELECT cache_write_tokens AS cw, cache_write_1h_tokens AS cw1h FROM usage_events")
        .get() as Record<string, number>;
      expect(row.cw).toBe(1000);
      expect(row.cw1h).toBe(900);
    }, store);
  });

  it("reports zero 1h writes for transcripts predating the TTL breakdown", () => {
    writeJsonl("p/old.jsonl", [
      assistantMsg(crewCwd, "m2", "r2", "claude-opus-4-8", {
        input_tokens: 10,
        cache_creation_input_tokens: 1000,
        output_tokens: 5,
      }),
    ]);
    scan({ storePath: store, root, full: true });
    withStore((db) => {
      const row = db
        .prepare("SELECT cache_write_tokens AS cw, cache_write_1h_tokens AS cw1h FROM usage_events")
        .get() as Record<string, number>;
      expect(row.cw).toBe(1000);
      expect(row.cw1h).toBe(0);
    }, store);
  });

  it("ingests billable assistant messages with pipeline attribution + tags", () => {
    writeRepoAliases(tmp.dir);
    writeJsonl("p/t.jsonl", [
      assistantMsg(crewCwd, "m1", "r1", "claude-opus-4-8", {
        input_tokens: 100,
        cache_read_input_tokens: 20,
        cache_creation_input_tokens: 5,
        output_tokens: 50,
      }),
      { type: "user", message: { content: "hi" } },
    ]);

    const summary = scan({ storePath: store, root, full: true });
    expect(summary.source).toBe("claude");
    expect(summary.count).toBe(1);

    withStore((db) => {
      const row = db
        .prepare(
          "SELECT source, lane, work_ref, project, model, input_tokens AS i, output_tokens AS o, cache_read_tokens AS cr, cache_write_tokens AS cw, cwd FROM usage_events",
        )
        .get() as Record<string, unknown>;
      expect(row).toMatchObject({
        source: "skeleton-crew",
        lane: "pipeline",
        work_ref: "bf1v2-auto",
        project: "billfold",
        model: "claude-opus-4-8",
        i: 100,
        o: 50,
        cr: 20,
        cw: 5,
        cwd: crewCwd,
      });

      const tags = (db.prepare("SELECT tag FROM usage_event_tags ORDER BY tag").all() as { tag: string }[]).map(
        (t) => t.tag,
      );
      expect(tags).toEqual(["billfold-backend", "skeleton-crew"]);
    }, store);
  });

  it("captures thinking chars/turns from thinking blocks", () => {
    const thinking = "думать".repeat(20);
    writeJsonl("p/t.jsonl", [
      assistantMsg("/Users/k/Projects/foo", "m1", "r1", "claude-opus-4-8", { input_tokens: 10, output_tokens: 5 }, [
        { type: "thinking", thinking },
        { type: "text", text: "answer" },
      ]),
      assistantMsg("/Users/k/Projects/foo", "m2", "r2", "claude-opus-4-8", { input_tokens: 10, output_tokens: 5 }, [
        { type: "text", text: "plain" },
      ]),
    ]);

    expect(scan({ storePath: store, root, full: true }).count).toBe(2);

    withStore((db) => {
      const rows = db
        .prepare("SELECT thinking_chars AS c, thinking_turns AS t FROM usage_events ORDER BY dedup_key")
        .all() as { c: number; t: number }[];
      expect(rows).toEqual([{ c: thinking.length, t: 1 }, { c: 0, t: 0 }]);
    }, store);
  });

  it("full rescan restamps thinking columns on existing rows (backfill)", () => {
    const plain = assistantMsg("/Users/k/Projects/foo", "m1", "r1", "claude-opus-4-8", {
      input_tokens: 10,
      output_tokens: 5,
    });
    const p = writeJsonl("p/t.jsonl", [plain]);
    expect(scan({ storePath: store, root, full: true }).count).toBe(1);

    const withThinking = assistantMsg("/Users/k/Projects/foo", "m1", "r1", "claude-opus-4-8", {
      input_tokens: 10,
      output_tokens: 5,
    }, [{ type: "thinking", thinking: "abcde" }]);
    fs.writeFileSync(p, JSON.stringify(withThinking) + "\n");

    expect(scan({ storePath: store, root, full: true }).count).toBe(0);

    withStore((db) => {
      expect(countUsageEvents(db)).toBe(1);
      const row = db.prepare("SELECT thinking_chars AS c, thinking_turns AS t FROM usage_events").get() as {
        c: number;
        t: number;
      };
      expect(row).toEqual({ c: 5, t: 1 });
    }, store);
  });

  it("incremental offset: rescan reads only appended bytes and dedups", () => {
    const p = writeJsonl("p/t.jsonl", [
      assistantMsg("/p/foo", "m1", "r1", "claude-opus-4-8", { input_tokens: 1, output_tokens: 1 }),
    ]);

    expect(scan({ storePath: store, root }).count).toBe(1);
    expect(scan({ storePath: store, root }).count).toBe(0);

    fs.appendFileSync(
      p,
      JSON.stringify(
        assistantMsg("/p/foo", "m2", "r2", "claude-opus-4-8", { input_tokens: 2, output_tokens: 2 }),
      ) + "\n",
    );
    expect(scan({ storePath: store, root }).count).toBe(1);

    withStore((db) => {
      expect(countUsageEvents(db)).toBe(2);
      expect(getOffset(db, "claude", "last_scan_at")).not.toBeNull();
    }, store);
  });

  it("skips synthetic/blank models", () => {
    writeJsonl("p/t.jsonl", [
      assistantMsg("/x", "m1", "r1", "<synthetic>", { input_tokens: 5, output_tokens: 5 }),
    ]);
    expect(scan({ storePath: store, root, full: true }).count).toBe(0);
  });

  it("registered session tags override cwd-derived defaults", () => {
    withStore((db) => {
      upsertSessionTags(db, "skeleton-crew", "sess-1", ["hotfix", "billfold"]);
    }, store);

    writeJsonl("p/t.jsonl", [
      assistantMsg(crewCwd, "m1", "r1", "claude-opus-4-8", { input_tokens: 10, output_tokens: 5 }),
    ]);
    scan({ storePath: store, root, full: true });

    withStore((db) => {
      const tags = (
        db.prepare("SELECT tag FROM usage_event_tags ORDER BY tag").all() as { tag: string }[]
      ).map((t) => t.tag);
      expect(tags).toEqual(["billfold", "hotfix"]);
    }, store);
  });
});
