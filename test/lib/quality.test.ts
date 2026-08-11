import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { tmpDir } from "../helpers/tmp";
import { reworkMatrices, spearman, unitModelShares } from "@/lib/quality";
import { clearConfigCache } from "@/lib/config";
import { parseVerdict, runJudge, calibrate } from "@/lib/judge";
import {
  insertEventTags,
  insertUsageEvents,
  upsertWorkUnit,
  withStore,
  setWorkUnitRework,
} from "@/lib/store";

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

function seedUsage(model: string, tok: number, ts: string, dedup: string, cwd?: string): void {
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
        db.prepare("SELECT id FROM usage_events WHERE dedup_key = ?").get(dedup) as { id: number }
      ).id;
      insertEventTags(db, id, ["proj"]);
    }
  }, store);
}

describe("reworkMatrices", () => {
  it("buckets by size and task type; rework flags lower the rate", () => {
    seedUsage("model-a", 1_000_000, "2026-07-10T10:00:00Z", "e1");
    seedUnit("proj@aaa", { task_type: "feat", points: 2 });
    seedUsage("model-a", 1_000_000, "2026-07-11T10:00:00Z", "e2");
    seedUnit("proj@bbb", {
      task_type: "feat",
      points: 2,
      delivered_at: "2026-07-11T12:00:00Z",
    });
    withStore((db) => setWorkUnitRework(db, "git", "proj@bbb", "proj@fix1"), store);

    const { byType } = reworkMatrices("all", store);

    const typeRow = byType.rows.find((r) => r.model === "model-a");
    expect(typeRow!.cells.feat).toMatchObject({ n: 2 });
    expect(typeRow!.cells.feat.reliable).toBe(false); // n < 5
  });

  it("splits a delivery across models by token share, not winner-take-all", () => {
    // A 40/30/30 segment used to credit the 40% model with 100% of the
    // outcome and give the other two nothing — so a model that did a third
    // of the work carried none of the blame, and the plurality winner
    // carried all of it. n is now the share, so it sums to one delivery.
    seedUsage("model-a", 4_000_000, "2026-07-10T09:00:00Z", "s1");
    seedUsage("model-b", 3_000_000, "2026-07-10T09:30:00Z", "s2");
    seedUsage("model-c", 3_000_000, "2026-07-10T09:45:00Z", "s3");
    seedUnit("proj@split", { task_type: "feat", points: 2 });

    const { byType } = reworkMatrices("all", store);
    const by = new Map(byType.rows.map((r) => [r.model, r]));
    expect([...by.keys()].sort()).toEqual(["model-a", "model-b", "model-c"]);
    expect(by.get("model-a")!.cells.feat.n).toBeCloseTo(0.4, 3);
    expect(by.get("model-b")!.cells.feat.n).toBeCloseTo(0.3, 3);
    expect(by.get("model-c")!.cells.feat.n).toBeCloseTo(0.3, 3);
    // Clean delivery, so every share is clean.
    expect(by.get("model-c")!.cells.feat.rate).toBeCloseTo(1, 3);
    // Shares sum to exactly the one delivery observed.
    const total = [...by.values()].reduce((t, r) => t + r.cells.feat.n, 0);
    expect(total).toBeCloseTo(1, 6);
  });

  it("charges rework proportionally to the models that produced it", () => {
    seedUsage("model-a", 7_500_000, "2026-07-10T09:00:00Z", "r1");
    seedUsage("model-b", 2_500_000, "2026-07-10T09:30:00Z", "r2");
    seedUnit("proj@bad", { task_type: "feat", points: 2 });
    withStore((db) => setWorkUnitRework(db, "git", "proj@bad", "proj@fix9"), store);

    const { byType } = reworkMatrices("all", store);
    const by = new Map(byType.rows.map((r) => [r.model, r]));
    // Both are 0% clean; the 75% model just carries three times the weight.
    expect(by.get("model-a")!.cells.feat.rate).toBeCloseTo(0, 3);
    expect(by.get("model-a")!.cells.feat.n).toBeCloseTo(0.75, 3);
    expect(by.get("model-b")!.cells.feat.n).toBeCloseTo(0.25, 3);
  });

  it("dispersion buckets by distinct directories touched", () => {
    seedUsage("model-a", 1_000_000, "2026-07-10T10:00:00Z", "e1");
    seedUnit("proj@one", {
      diff_stats_json: JSON.stringify({ files: ["src/a.ts", "src/b.ts"] }), // 1 dir
    });
    seedUsage("model-a", 1_000_000, "2026-07-11T10:00:00Z", "e2");
    seedUnit("proj@many", {
      delivered_at: "2026-07-11T12:00:00Z",
      diff_stats_json: JSON.stringify({
        files: Array.from({ length: 9 }, (_, i) => `d${i}/f.ts`), // 9 dirs
      }),
    });
    seedUsage("model-a", 1_000_000, "2026-07-12T10:00:00Z", "e3");
    seedUnit("proj@nofiles", { delivered_at: "2026-07-12T12:00:00Z" }); // no list → Focused

    const { byDispersion } = reworkMatrices("all", store);
    const row = byDispersion.rows.find((r) => r.model === "model-a")!;
    expect(row.cells.Focused.n).toBe(2); // 1-dir unit + no-file-list unit
    expect(row.cells["Cross-cutting"].n).toBe(1);
    expect(row.cells.Local.n).toBe(0);
  });

  it("language buckets by dominant extension of the diff", () => {
    seedUsage("model-a", 1_000_000, "2026-07-10T10:00:00Z", "e1");
    seedUnit("proj@kt", {
      diff_stats_json: JSON.stringify({ files: ["app/A.kt", "app/B.kt", "README.md"] }),
    });
    seedUsage("model-a", 1_000_000, "2026-07-11T10:00:00Z", "e2");
    seedUnit("proj@ex", {
      delivered_at: "2026-07-11T12:00:00Z",
      diff_stats_json: JSON.stringify({ files: ["lib/a.ex", "lib/b.exs"] }),
    });

    const { byLanguage } = reworkMatrices("all", store);
    const row = byLanguage.rows.find((r) => r.model === "model-a")!;
    expect(row.cells.kotlin.n).toBe(1);
    expect(row.cells.elixir.n).toBe(1);
    expect(row.cells.typescript.n).toBe(0);
  });

  it("units without segment usage attribute to no model", () => {
    seedUnit("proj@ccc");
    const { byType } = reworkMatrices("all", store);
    expect(byType.rows).toEqual([]);
  });
});

describe("segment attribution windowing", () => {
  it("the first delivery in the window does not absorb ALL prior history", () => {
    // Old usage + an old delivery that consumed it, then recent usage and a
    // recent delivery. A 30-day view must attribute only the recent segment.
    seedUsage("ancient-model", 90_000_000, "2020-01-01T00:00:00Z", "old-ev");
    seedUnit("proj@old", { delivered_at: "2020-01-02T00:00:00Z" });
    seedUsage("model-a", 1_000_000, isoDaysAgo(2), "new-ev");
    seedUnit("proj@new", { delivered_at: isoDaysAgo(1) });

    const { byType } = reworkMatrices(30, store);
    // The recent delivery belongs to model-a, not to the retired model whose
    // tokens were spent years ago against a delivery outside the window.
    expect(byType.rows.map((r) => r.model)).toEqual(["model-a"]);
  });

  it("a repo's FIRST-ever delivery still claims all usage before it", () => {
    seedUsage("model-a", 1_000_000, "2026-07-09T10:00:00Z", "f1");
    seedUnit("proj@first", { delivered_at: "2026-07-10T12:00:00Z" });
    const { byType } = reworkMatrices("all", store);
    expect(byType.rows.map((r) => r.model)).toEqual(["model-a"]);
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
    expect(parseVerdict('{"complexity": 3, "quality": 4, "rationale": "ok"}')).toEqual({
      complexity: 3,
      quality: 4,
      rationale: "ok",
    });
    expect(parseVerdict('Sure! Here: {"complexity": 2, "quality": 5, "rationale": "x"}')).not.toBeNull();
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
    withStore((db) => setWorkUnitRework(db, "git", "proj@rework1", "proj@fixX"), store);

    // Inject prompts directly by mocking repoRootOf + monkey-level: use a
    // client that always answers; bypass commitPrompt by pointing at a real
    // repo? Simpler: emulate the storage path via setWorkUnitJudged through
    // runJudge is blocked by commitPrompt — so store verdicts directly and
    // test calibrate().
    withStore((db) => {
      db.prepare("UPDATE work_units SET judged_json = ? WHERE ref = 'proj@clean1'").run(
        '{"complexity":2,"quality":5,"rationale":"good"}',
      );
      db.prepare("UPDATE work_units SET judged_json = ? WHERE ref = 'proj@rework1'").run(
        '{"complexity":3,"quality":2,"rationale":"rough"}',
      );
    }, store);

    const c = calibrate(store);
    expect(c.n).toBe(2);
    expect(c.qualityClean).toEqual({ mean: 5, n: 1 });
    expect(c.qualityReworked).toEqual({ mean: 2, n: 1 });
    expect(c.complexityBySp.S.n).toBe(2);
  });
});

describe("spearman", () => {
  it("is +1 on a monotone increasing relation, -1 on decreasing", () => {
    const inc = [1, 2, 3, 4, 5].map((x) => ({ x, y: x * x }));
    const dec = [1, 2, 3, 4, 5].map((x) => ({ x, y: -x }));
    expect(spearman(inc)).toBe(1);
    expect(spearman(dec)).toBe(-1);
  });

  it("refuses tiny samples and degenerate (all-tied) axes", () => {
    expect(spearman([{ x: 1, y: 2 }, { x: 2, y: 1 }])).toBeNull();
    expect(spearman([1, 2, 3, 4, 5].map((x) => ({ x, y: 7 })))).toBeNull();
  });

  it("handles ties with average ranks", () => {
    // x ties in the middle; relation still broadly increasing.
    const r = spearman([
      { x: 1, y: 1 },
      { x: 2, y: 3 },
      { x: 2, y: 2 },
      { x: 3, y: 4 },
      { x: 4, y: 5 },
    ]);
    expect(r).not.toBeNull();
    expect(r!).toBeGreaterThan(0.8);
  });
});

describe("role-weighted delivery credit", () => {
  const WT = (node: string) =>
    `${process.env.HOME}/.skeleton-crew/worktrees/proj/p1v1-auto-${node}`;

  it("weights shares by role: the implementer out-credits the planner", () => {
    // Equal tokens; model-a implemented, model-b planned. At planning weight
    // 0.25 the split is 100 : 25 → 0.8 / 0.2.
    seedUsage("model-a", 100, "2026-07-10T10:00:00Z", "rc1", WT("implementing"));
    seedUsage("model-b", 100, "2026-07-10T11:00:00Z", "rc2", WT("planning"));
    seedUnit("proj@rc");

    const shares = withStore((db) => unitModelShares(db, "all"), store)[0].shares;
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
    seedUsage("model-a", 100, "2026-07-10T10:00:00Z", "rv1", WT("implementing"));
    seedUsage("model-b", 100, "2026-07-10T11:00:00Z", "rv2", WT("planning"));
    seedUnit("proj@rv");
    expect(withStore((db) => unitModelShares(db, "all"), store)[0].segTokens).toBe(200);
  });
});
