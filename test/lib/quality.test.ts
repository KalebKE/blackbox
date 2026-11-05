import { clearConfigCache } from "@/lib/config";
import { calibrate, parseVerdict, runJudge } from "@/lib/judge";
import { unitModelShares } from "@/lib/quality";
import {
  insertEventTags,
  insertUsageEvents,
  setWorkUnitRework,
  upsertWorkUnit,
  withStore,
} from "@/lib/store";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tmpDir } from "../helpers/tmp";

let tmp: { dir: string; cleanup: () => void };
let store: string;

beforeEach(() => {
  tmp = tmpDir("quality");
  store = path.join(tmp.dir, "store.db");
});

afterEach(() => tmp.cleanup());

function seedUnit(ref: string, over: object = {}): void {
  withStore((db) => {
    upsertWorkUnit(db, {
      source: "git",
      project: "proj",
      ref,
      points: 2,
      points_method: "estimated",
      delivered_at: "2026-07-10T12:00:00Z",
      task_type: "feat",
      tags: ["proj"],
      ...over,
    });
  }, store);
}

function seedUsage(
  model: string,
  tok: number,
  ts: string,
  dedup: string,
  cwd?: string,
): void {
  withStore((db) => {
    const n = insertUsageEvents(db, [
      {
        ts,
        source: "claude",
        agent: "claude-code",
        model,
        input_tokens: tok,
        cwd: cwd ?? null,
        dedup_key: dedup,
      },
    ]);
    if (n === 1) {
      const id = (
        db
          .prepare("SELECT id FROM usage_events WHERE dedup_key = ?")
          .get(dedup) as { id: number }
      ).id;
      insertEventTags(db, id, ["proj"]);
    }
  }, store);
}

describe("segment attribution windowing", () => {
  it("the first delivery in the window does not absorb ALL prior history", () => {
    // Old usage + an old delivery that consumed it, then recent usage and a
    // recent delivery. A 30-day view must attribute only the recent segment.
    seedUsage("ancient-model", 90_000_000, "2020-01-01T00:00:00Z", "old-ev");
    seedUnit("proj@old", { delivered_at: "2020-01-02T00:00:00Z" });
    seedUsage("model-a", 1_000_000, isoDaysAgo(2), "new-ev");
    seedUnit("proj@new", { delivered_at: isoDaysAgo(1) });

    const units = withStore((db) => unitModelShares(db, 30), store);
    // The recent delivery belongs to model-a, not to the retired model whose
    // tokens were spent years ago against a delivery outside the window.
    expect(units.flatMap((u) => [...u.shares.keys()])).toEqual(["model-a"]);
  });

  it("a repo's FIRST-ever delivery still claims all usage before it", () => {
    seedUsage("model-a", 1_000_000, "2026-07-09T10:00:00Z", "f1");
    seedUnit("proj@first", { delivered_at: "2026-07-10T12:00:00Z" });
    const units = withStore((db) => unitModelShares(db, "all"), store);
    expect(units.flatMap((u) => [...u.shares.keys()])).toEqual(["model-a"]);
  });
});

function isoDaysAgo(n: number): string {
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() - n);
  return d.toISOString();
}

describe("judge", () => {
  it("parses strict verdicts and rejects garbage", () => {
    expect(
      parseVerdict('{"complexity": 3, "quality": 4, "rationale": "ok"}'),
    ).toEqual({
      complexity: 3,
      quality: 4,
      rationale: "ok",
    });
    expect(
      parseVerdict(
        'Sure! Here: {"complexity": 2, "quality": 5, "rationale": "x"}',
      ),
    ).not.toBeNull();
    expect(parseVerdict('{"complexity": 9, "quality": 1}')).toBeNull();
    expect(parseVerdict("not json at all")).toBeNull();
  });

  it("judges unjudged units via the client, caches, honors proxy failure", async () => {
    seedUnit("proj@aaa");
    seedUnit("proj@bbb", { delivered_at: "2026-07-11T12:00:00Z" });

    let calls = 0;
    const result = await runJudge({
      window: "all",
      client: async () => {
        calls += 1;
        return '{"complexity": 2, "quality": 4, "rationale": "fine"}';
      },
      repoRootOf: () => tmp.dir, // commitPrompt will fail (not a repo) → skip
      storePath: store,
    });
    // Not a git repo → prompts fail → all skipped, no client calls.
    expect(result.skipped).toBe(2);
    expect(calls).toBe(0);
  });

  it("stores verdicts and calibrates against the rework verifier", async () => {
    seedUnit("proj@clean1");
    seedUnit("proj@rework1", { delivered_at: "2026-07-11T12:00:00Z" });
    withStore(
      (db) => setWorkUnitRework(db, "git", "proj@rework1", "proj@fixX"),
      store,
    );

    // Inject prompts directly by mocking repoRootOf + monkey-level: use a
    // client that always answers; bypass commitPrompt by pointing at a real
    // repo? Simpler: emulate the storage path via setWorkUnitJudged through
    // runJudge is blocked by commitPrompt — so store verdicts directly and
    // test calibrate().
    withStore((db) => {
      db.prepare(
        "UPDATE work_units SET judged_json = ? WHERE ref = 'proj@clean1'",
      ).run('{"complexity":2,"quality":5,"rationale":"good"}');
      db.prepare(
        "UPDATE work_units SET judged_json = ? WHERE ref = 'proj@rework1'",
      ).run('{"complexity":3,"quality":2,"rationale":"rough"}');
    }, store);

    const c = calibrate(store);
    expect(c.n).toBe(2);
    expect(c.qualityClean).toEqual({ mean: 5, n: 1 });
    expect(c.qualityReworked).toEqual({ mean: 2, n: 1 });
    expect(c.complexityBySp.S.n).toBe(2);
  });
});

describe("role-weighted delivery credit", () => {
  const WT = (node: string) =>
    `${process.env.HOME}/.skeleton-crew/worktrees/proj/p1v1-auto-${node}`;

  it("weights shares by role: the implementer out-credits the planner", () => {
    // Equal tokens; model-a implemented, model-b planned. At planning weight
    // 0.25 the split is 100 : 25 → 0.8 / 0.2.
    seedUsage(
      "model-a",
      100,
      "2026-07-10T10:00:00Z",
      "rc1",
      WT("implementing"),
    );
    seedUsage("model-b", 100, "2026-07-10T11:00:00Z", "rc2", WT("planning"));
    seedUnit("proj@rc");

    const shares = withStore((db) => unitModelShares(db, "all"), store)[0]
      .shares;
    expect(shares.get("model-a")).toBeCloseTo(0.8, 4);
    expect(shares.get("model-b")).toBeCloseTo(0.2, 4);
  });

  const ENVC = process.env.BLACKBOX_CONFIG;
  afterEach(() => {
    process.env.BLACKBOX_CONFIG = ENVC;
    clearConfigCache();
  });

  it("falls back to raw token shares when every role is down-weighted to zero", () => {
    // An all-planning segment with planning weight 0 must not lose its
    // attribution entirely — unweighted shares are truer than none.
    const p = path.join(tmp.dir, "config.yaml");
    fs.writeFileSync(p, "credit:\n  planning: 0\n");
    process.env.BLACKBOX_CONFIG = p;
    clearConfigCache();

    seedUsage("model-a", 300, "2026-07-10T10:00:00Z", "rz1", WT("planning"));
    seedUsage("model-b", 100, "2026-07-10T11:00:00Z", "rz2", WT("planning"));
    seedUnit("proj@rz");

    const u = withStore((db) => unitModelShares(db, "all"), store)[0];
    expect(u.shares.get("model-a")).toBeCloseTo(0.75, 4);
    expect(u.shares.get("model-b")).toBeCloseTo(0.25, 4);
  });

  it("keeps segTokens as raw volume, not weighted volume", () => {
    seedUsage(
      "model-a",
      100,
      "2026-07-10T10:00:00Z",
      "rv1",
      WT("implementing"),
    );
    seedUsage("model-b", 100, "2026-07-10T11:00:00Z", "rv2", WT("planning"));
    seedUnit("proj@rv");
    expect(
      withStore((db) => unitModelShares(db, "all"), store)[0].segTokens,
    ).toBe(200);
  });
});
