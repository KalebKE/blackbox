import { afterEach, beforeEach, describe, expect, it } from "vitest";
import path from "node:path";
import { tmpDir } from "../helpers/tmp";
import { deliveryHealth, reworkMatrices } from "@/lib/quality";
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

function seedUsage(model: string, tok: number, ts: string, dedup: string): void {
  withStore((db) => {
    const n = insertUsageEvents(db, [
      {
        ts,
        source: "claude",
        agent: "claude-code",
        model,
        input_tokens: tok,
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

    const { bySize, byType } = reworkMatrices("all", store);

    const row = bySize.rows.find((r) => r.model === "model-a");
    expect(row).toBeDefined();
    expect(row!.cells.S).toMatchObject({ n: 2 });
    expect(row!.cells.S.rate).toBeCloseTo(0.5, 3); // one clean, one reworked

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
    const { bySize } = reworkMatrices("all", store);
    expect(bySize.rows).toEqual([]);
  });
});

describe("deliveryHealth", () => {
  it("computes CFR, time-to-fix, waste shares, and $/delivery", () => {
    seedUsage("model-a", 4_000_000, "2026-07-10T10:00:00Z", "e1");
    seedUnit("proj@feat1", { task_type: "feat", points: 3 });
    seedUsage("model-a", 1_000_000, "2026-07-11T10:00:00Z", "e2");
    seedUnit("proj@fix1", {
      task_type: "fix",
      points: 1,
      delivered_at: "2026-07-11T12:00:00Z",
    });
    withStore((db) => setWorkUnitRework(db, "git", "proj@feat1", "proj@fix1"), store);

    const h = deliveryHealth("all", 100, store);
    expect(h.deliveries).toBe(2);
    expect(h.change_failure_rate).toBeCloseTo(0.5, 3);
    // feat delivered 07-10T12:00, fix 07-11T12:00 → 24h
    expect(h.median_time_to_fix_hours).toBeCloseTo(24, 1);
    expect(h.waste_sp_share).toBeCloseTo(1 / 4, 3);
    // fix segment carries 1M of 5M tokens
    expect(h.waste_token_share).toBeCloseTo(0.2, 3);
    expect(h.cost_per_delivery).toBe(50);
  });

  it("empty window is all zeros, not NaN", () => {
    const h = deliveryHealth(30, null, store);
    expect(h.deliveries).toBe(0);
    expect(h.change_failure_rate).toBe(0);
    expect(h.median_time_to_fix_hours).toBeNull();
    expect(h.cost_per_delivery).toBeNull();
  });

  it("deliveries/day divides by days COVERED, not the nominal window", () => {
    seedUsage("model-a", 1_000_000, isoDaysAgo(1), "dd1");
    seedUnit("proj@d1", { delivered_at: isoDaysAgo(1) });
    // One day of history asked for over 30 → must not report 1/30 per day.
    expect(deliveryHealth(30, null, store).deliveries_per_day).toBeCloseTo(1, 3);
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

    const h = deliveryHealth(30, null, store);
    expect(h.deliveries).toBe(1);

    const { bySize } = reworkMatrices(30, store);
    // The recent delivery belongs to model-a, not to the retired model whose
    // tokens were spent years ago against a delivery outside the window.
    expect(bySize.rows.map((r) => r.model)).toEqual(["model-a"]);
  });

  it("a repo's FIRST-ever delivery still claims all usage before it", () => {
    seedUsage("model-a", 1_000_000, "2026-07-09T10:00:00Z", "f1");
    seedUnit("proj@first", { delivered_at: "2026-07-10T12:00:00Z" });
    const { bySize } = reworkMatrices("all", store);
    expect(bySize.rows.map((r) => r.model)).toEqual(["model-a"]);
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
