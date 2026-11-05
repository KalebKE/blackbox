import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { tmpDir } from "../../helpers/tmp";
import * as litellm from "@/lib/ingest/litellm";
import * as sessionTags from "@/lib/ingest/session-tags";
import { classify, crewPathSuffix } from "@/lib/ingest/attribution";
import { countUsageEvents, getSessionTags, withStore } from "@/lib/store";
import { clearCache } from "@/lib/tags";
import { clearRepoTagCache } from "@/lib/repo-tags";
import { retag } from "@/lib/retag";

let tmp: { dir: string; cleanup: () => void };
let store: string;

const NO_REPOS = process.env.BLACKBOX_REPOS;
const NO_RULES = process.env.BLACKBOX_RULES;

beforeEach(() => {
  tmp = tmpDir("sources");
  store = path.join(tmp.dir, "store.db");
  clearCache();
  process.env.BLACKBOX_RULES = NO_RULES;
});

afterEach(() => {
  process.env.BLACKBOX_REPOS = NO_REPOS;
  clearRepoTagCache();
  tmp.cleanup();
  clearCache();
  process.env.BLACKBOX_RULES = NO_RULES;
});

describe("attribution", () => {
  it("recognizes resolved crew roots even when historical worktree children are gone", () => {
    const target=path.join(tmp.dir,'CrewState'),link=path.join(tmp.dir,'.crew');
    fs.mkdirSync(target);fs.symlinkSync(target,link);
    expect(crewPathSuffix(fs.realpathSync(target)+'/worktrees/app/task-auto-implementing',link)).toBe('worktrees/app/task-auto-implementing');
    expect(crewPathSuffix(target+'-other/worktrees/app/task-auto-implementing',link)).toBeNull();
  });
  it("classifies worktrees, oversight dirs, and interactive cwds", () => {
    expect(classify("/u/.skeleton-crew/worktrees/billfold/bf14v2-auto-local_review", "claude")).toEqual({
      lane: "pipeline",
      source: "skeleton-crew",
      work_ref: "bf14v2-auto",
      project: "billfold",
    });
    expect(classify("/u/.skeleton-crew/agents/captain", "codex")).toMatchObject({
      lane: "oversight",
      source: "codex",
    });
    expect(classify("/u/Projects/tracqi-web", "claude")).toMatchObject({
      lane: "interactive",
      source: "claude",
      project: "tracqi-web",
    });
    expect(classify(null, "codex")).toMatchObject({ lane: "interactive", project: null });
  });
});

describe("litellm scanner", () => {
  const line = (callId: string, over: object = {}) =>
    JSON.stringify({
      ts: "2026-07-22T14:40:30.210903+00:00",
      model: "gemini-2.5-flash",
      litellm_call_id: callId,
      cost_usd: 4.3e-6,
      input_tokens: 6,
      output_tokens: 1,
      cache_read_tokens: 0,
      ...over,
    });

  it("ingests spend-log lines with source-default tag; offset-tracked; dedups", () => {
    const log = path.join(tmp.dir, "blackbox-usage.jsonl");
    fs.writeFileSync(log, line("call-1") + "\nnot json\n" + line("call-2") + "\n");

    expect(litellm.scan({ path: log, storePath: store })).toMatchObject({
      source: "litellm",
      count: 2,
    });
    expect(litellm.scan({ path: log, storePath: store }).count).toBe(0);

    fs.appendFileSync(log, line("call-1") + "\n" + line("call-3") + "\n");
    expect(litellm.scan({ path: log, storePath: store }).count).toBe(1);

    withStore((db) => {
      expect(countUsageEvents(db)).toBe(3);
      const row = db
        .prepare("SELECT cost_usd_reported AS c FROM usage_events LIMIT 1")
        .get() as { c: number };
      expect(row.c).toBeCloseTo(4.3e-6, 9);
      const tags = (db.prepare("SELECT DISTINCT tag FROM usage_event_tags").all() as {
        tag: string;
      }[]).map((t) => t.tag);
      expect(tags).toEqual(["litellm"]);
    }, store);
  });

  it("missing log file is a zero-count scan", () => {
    expect(litellm.scan({ path: path.join(tmp.dir, "nope.jsonl"), storePath: store }).count).toBe(0);
  });

  it("rules file overrides the source-default tag", () => {
    const rules = path.join(tmp.dir, "rules.yaml");
    fs.writeFileSync(rules, `- match: {model: "gemini-*"}\n  tags: [lmstudio]\n`);
    process.env.BLACKBOX_RULES = rules;
    clearCache();

    const log = path.join(tmp.dir, "usage.jsonl");
    fs.writeFileSync(log, line("call-9") + "\n");
    expect(litellm.scan({ path: log, storePath: store }).count).toBe(1);

    withStore((db) => {
      const tags = (db.prepare("SELECT DISTINCT tag FROM usage_event_tags").all() as {
        tag: string;
      }[]).map((t) => t.tag);
      expect(tags).toEqual(["lmstudio"]);
    }, store);
  });
});

describe("session-tags scanner", () => {
  it("upserts registrations from the jsonl drop; offset-tracked", () => {
    const drop = path.join(tmp.dir, "session-tags.jsonl");
    fs.writeFileSync(
      drop,
      JSON.stringify({ source: "claude", session_id: "s1", tags: ["oncall"] }) +
        "\n" +
        "garbage\n",
    );

    expect(sessionTags.scan({ path: drop, storePath: store }).count).toBe(1);
    expect(sessionTags.scan({ path: drop, storePath: store }).count).toBe(0);

    fs.appendFileSync(
      drop,
      JSON.stringify({ source: "claude", session_id: "s1", tags: ["oncall", "billfold"] }) + "\n",
    );
    expect(sessionTags.scan({ path: drop, storePath: store }).count).toBe(1);

    withStore((db) => {
      expect(getSessionTags(db, "claude", "s1")).toEqual(["oncall", "billfold"]);
    }, store);
  });
});

describe("retag", () => {
  it("re-resolves cwd rows, keeps NULL-cwd rows, rebuilds work-unit tags", () => {
    const reposP = path.join(tmp.dir, "repos.yaml");
    fs.writeFileSync(reposP, "tag_aliases:\n  billfold: billfold-backend\n");
    process.env.BLACKBOX_REPOS = reposP;
    clearRepoTagCache();
    withStore((db) => {
      db.prepare(
        `INSERT INTO usage_events (source, session_id, cwd, model, dedup_key) VALUES
         ('claude', 's1', '/u/.skeleton-crew/worktrees/billfold/x-auto-impl', 'm', 'e1'),
         ('claude', 's2', NULL, 'm', 'e2')`,
      ).run();
      db.prepare("INSERT INTO usage_event_tags (event_id, tag) VALUES (1, 'stale'), (2, 'migrated')").run();
      db.prepare(
        "INSERT INTO work_units (source, ref, points, points_method) VALUES ('skeleton-crew', 'w1', 1, 'label')",
      ).run();
    }, store);

    const result = retag(store);
    expect(result).toEqual({ events_reresolved: 1, events_kept: 1, work_units_retagged: 1 });

    withStore((db) => {
      const tags = db
        .prepare("SELECT event_id, tag FROM usage_event_tags ORDER BY event_id, tag")
        .all() as { event_id: number; tag: string }[];
      expect(tags).toEqual([
        { event_id: 1, tag: "billfold-backend" },
        { event_id: 1, tag: "skeleton-crew" },
        { event_id: 2, tag: "migrated" },
      ]);
      const wt = db.prepare("SELECT tag FROM work_unit_tags").all() as { tag: string }[];
      expect(wt).toEqual([{ tag: "skeleton-crew" }]);
    }, store);
  });
});
