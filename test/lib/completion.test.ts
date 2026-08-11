import { afterEach, beforeEach, describe, expect, it } from "vitest";
import path from "node:path";
import { tmpDir } from "../helpers/tmp";
import {
  armPerformance,
  costOfOutput,
  costCurve,
  costTrend,
  paretoFrontier,
  priceVsFirstPass,
  REWORK_WINDOW_DAYS,
  type ArmRow,
} from "@/lib/completion";
import { fleetSummary } from "@/lib/metrics";
import {
  insertEventTags,
  insertUsageEvents,
  setWorkUnitRework,
  upsertModelRate,
  upsertWorkUnit,
  withStore,
} from "@/lib/store";

let tmp: { dir: string; cleanup: () => void };
let store: string;

beforeEach(() => {
  tmp = tmpDir("completion");
  store = path.join(tmp.dir, "store.db");
  withStore((db) => {
    // $1 per million input tokens keeps the arithmetic legible.
    upsertModelRate(db, {
      model: "model-a",
      input_per_m: 1,
      output_per_m: 1,
      cache_read_per_m: 1,
      cache_write_per_m: 1,
    });
  }, store);
});

afterEach(() => tmp.cleanup());

/** N days before now, as an ISO instant (so window math is stable). */
function daysAgo(n: number): string {
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() - n);
  return d.toISOString();
}

function usage(tokensM: number, ts: string, dedup: string, tag = "proj"): void {
  withStore((db) => {
    const n = insertUsageEvents(db, [
      {
        ts,
        source: "claude",
        agent: "claude-code",
        model: "model-a",
        input_tokens: tokensM * 1_000_000,
        dedup_key: dedup,
      },
    ]);
    if (n === 1) {
      const id = (
        db.prepare("SELECT id FROM usage_events WHERE dedup_key = ?").get(dedup) as { id: number }
      ).id;
      insertEventTags(db, id, [tag]);
    }
  }, store);
}

function delivery(ref: string, at: string, over: object = {}): void {
  withStore((db) => {
    upsertWorkUnit(db, {
      source: "git",
      project: "proj",
      ref,
      points: 2,
      points_method: "estimated",
      delivered_at: at,
      task_type: "feat",
      tags: ["proj"],
      ...over,
    });
  }, store);
}

describe("costOfOutput", () => {
  it("charges every dollar in the window against the deliveries that survived", () => {
    // $10 of spend, two settled deliveries, one of them reworked.
    usage(4, daysAgo(40), "u1");
    delivery("proj@a", daysAgo(39));
    usage(6, daysAgo(38), "u2");
    delivery("proj@b", daysAgo(37));
    withStore((db) => setWorkUnitRework(db, "git", "proj@b", "proj@fix"), store);

    const c = costOfOutput("all", null, store);
    expect(c.deliveries).toBe(2);
    expect(c.clean).toBe(1);
    expect(c.reworked).toBe(1);
    expect(c.pending).toBe(0);
    // Failure-inclusive: the reworked delivery's $6 still counts against the
    // one delivery that actually held up.
    expect(c.spend_usd).toBeCloseTo(10, 2);
    expect(c.cost_per_clean).toBeCloseTo(10, 2);
    expect(c.clean_rate).toBeCloseTo(0.5, 3);
  });

  it("excludes deliveries too young to have been reworked yet", () => {
    // Settled and clean.
    usage(1, daysAgo(40), "u1");
    delivery("proj@old", daysAgo(39));
    // Delivered yesterday: the 7-day verifier has not had its chance.
    usage(1, daysAgo(2), "u2");
    delivery("proj@new", daysAgo(1));

    const c = costOfOutput("all", null, store);
    expect(c.deliveries).toBe(2);
    expect(c.pending).toBe(1);
    // Counting the pending one as clean would inflate the rate to 100%.
    expect(c.clean).toBe(1);
    expect(c.clean_rate).toBeCloseTo(1, 3);
    expect(c.settled).toBe(1);
  });

  it("eligibility depends on AGE alone, never on outcome", () => {
    // The trap: a young delivery that was reworked has "settled", but a young
    // delivery that is fine has not — only its clean counterpart is still
    // pending. Counting the first and excluding the second makes every recent
    // window look catastrophic (measured: a 7-day window read 0% clean,
    // 147 reworked, because a clean delivery CANNOT settle inside 7 days).
    usage(1, daysAgo(3), "u1");
    delivery("proj@quick", daysAgo(2));
    withStore((db) => setWorkUnitRework(db, "git", "proj@quick", "proj@fix"), store);

    const c = costOfOutput("all", null, store);
    expect(c.pending).toBe(1);
    expect(c.settled).toBe(0);
    expect(c.reworked).toBe(0);
    expect(c.clean_rate).toBeNull();
  });

  it("a window shorter than the verifier reports no rate at all", () => {
    usage(1, daysAgo(3), "u1");
    delivery("proj@a", daysAgo(2));
    usage(1, daysAgo(2), "u2");
    delivery("proj@b", daysAgo(1));
    withStore((db) => setWorkUnitRework(db, "git", "proj@b", "proj@fix"), store);

    // Nothing in a 7-day window has had 7 days. Saying "0% clean" would be a
    // statement about the calendar, not about the work.
    const c = costOfOutput(7, null, store);
    expect(c.deliveries).toBe(2);
    expect(c.pending).toBe(2);
    expect(c.clean_rate).toBeNull();
    expect(c.cost_per_clean).toBeNull();
  });

  it("names expensive failures: waste segments and the open tail", () => {
    // A fix delivery — its whole segment is waste by task_type.
    usage(2, daysAgo(40), "u1");
    delivery("proj@feat", daysAgo(39), { task_type: "feat" });
    usage(3, daysAgo(38), "u2");
    delivery("proj@fix", daysAgo(37), { task_type: "fix" });
    // Spend after the last delivery: nothing has shipped from it yet.
    usage(5, daysAgo(2), "u3");

    const c = costOfOutput("all", null, store);
    expect(c.spend_usd).toBeCloseTo(10, 2);
    expect(c.waste_usd).toBeCloseTo(3, 2); // the fix segment
    expect(c.open_tail_usd).toBeCloseTo(5, 2); // unshipped trailing spend
    // Invariant: every dollar lands in exactly one of the three lanes.
    expect(c.shipped_usd + c.waste_usd + c.open_tail_usd).toBeCloseTo(c.spend_usd, 2);
  });

  it("measures the rework multiplier (what a failure really cost)", () => {
    // $2 to build it, $6 in the fix that reworked it → 4x.
    usage(2, daysAgo(40), "u1");
    delivery("proj@bad", daysAgo(39));
    usage(6, daysAgo(38), "u2");
    delivery("proj@thefix", daysAgo(37), { task_type: "fix" });
    withStore((db) => setWorkUnitRework(db, "git", "proj@bad", "proj@thefix"), store);

    const c = costOfOutput("all", null, store);
    expect(c.rework_multiplier).toBeCloseTo(4, 2);
  });

  it("is all zeros and nulls on an empty window, never NaN", () => {
    const c = costOfOutput(30, null, store);
    expect(c.deliveries).toBe(0);
    expect(c.clean_rate).toBeNull();
    expect(c.cost_per_clean).toBeNull();
    expect(c.rework_multiplier).toBeNull();
    expect(c.spend_usd).toBe(0);
  });

  it("scopes to a tag when given one", () => {
    usage(4, daysAgo(40), "u1", "proj");
    delivery("proj@a", daysAgo(39));
    usage(9, daysAgo(40), "u2", "other-repo");

    expect(costOfOutput("all", "proj", store).spend_usd).toBeCloseTo(4, 2);
    expect(costOfOutput("all", null, store).spend_usd).toBeCloseTo(13, 2);
  });

  it("total spend reconciles with the fleet KPI — no multi-tag double-count", () => {
    // The same event carrying two tags is one dollar, not two. This is the
    // invariant that separates a cost metric from the per-tag comparison
    // tables (which deliberately fan out and say so).
    usage(4, daysAgo(40), "u1", "proj");
    withStore((db) => {
      const id = (
        db.prepare("SELECT id FROM usage_events WHERE dedup_key = 'u1'").get() as { id: number }
      ).id;
      insertEventTags(db, id, ["skeleton-crew", "interactive"]);
    }, store);
    delivery("proj@a", daysAgo(39));

    const c = costOfOutput("all", null, store);
    const fleet = fleetSummary("all", null, store);
    expect(c.spend_usd).toBeCloseTo(4, 2);
    expect(c.spend_usd).toBeCloseTo(fleet.cost_usd, 2);
  });

  it("a narrower window counts less spend, not the same spend", () => {
    usage(9, daysAgo(90), "old");
    delivery("proj@old", daysAgo(89));
    usage(2, daysAgo(5), "recent");
    delivery("proj@recent", daysAgo(4));

    expect(costOfOutput("all", null, store).spend_usd).toBeCloseTo(11, 2);
    expect(costOfOutput(30, null, store).spend_usd).toBeCloseTo(2, 2);
  });

  it("the pipeline marker never outranks the real repo tag (fleet-wide)", () => {
    // skeleton-crew is BOTH a real repo and the pipeline mode marker, so
    // crew events carry [skeleton-crew, <repo>]. Alphabetical tie-break let
    // skeleton-crew steal every repo sorting after "s" — measured live as
    // 55.8% of repo-tagged events, biasing per-delivery attribution. (The
    // tag-SCOPED view masks this: scoping shrinks the preference set to one
    // tag. The fleet view is where it shows.)
    withStore((db) => {
      const n = insertUsageEvents(db, [
        {
          ts: daysAgo(40),
          source: "skeleton-crew",
          agent: "claude-code",
          model: "model-a",
          input_tokens: 4_000_000,
          dedup_key: "crew-ev",
        },
      ]);
      if (n === 1) {
        const id = (
          db.prepare("SELECT id FROM usage_events WHERE dedup_key='crew-ev'").get() as {
            id: number;
          }
        ).id;
        // "tracklite" sorts AFTER "skeleton-crew" — the failing direction.
        insertEventTags(db, id, ["skeleton-crew", "tracklite"]);
      }
      // tracklite's delivery is a FIX, skeleton-crew's a feat: if the $4
      // attributes correctly it is waste; under the bug it hides in the
      // feat segment and waste reads 0.
      upsertWorkUnit(db, {
        source: "git",
        project: "tracklite",
        ref: "tracklite@aa1",
        points: 2,
        points_method: "estimated",
        delivered_at: daysAgo(39),
        task_type: "fix",
        tags: ["tracklite"],
      });
      upsertWorkUnit(db, {
        source: "git",
        project: "skeleton-crew",
        ref: "skeleton-crew@bb2",
        points: 2,
        points_method: "estimated",
        delivered_at: daysAgo(38),
        task_type: "feat",
        tags: ["skeleton-crew"],
      });
    }, store);

    const c = costOfOutput("all", null, store);
    expect(c.waste_usd).toBeCloseTo(4, 2);
  });

  it("exports the verifier window it censors on", () => {
    expect(REWORK_WINDOW_DAYS).toBe(7);
  });
});

describe("armPerformance", () => {
  const arm = (
    model: string,
    effort: string | null,
    tokensM: number,
    ts: string,
    dedup: string,
    cwd?: string,
  ) => {
    withStore((db) => {
      const n = insertUsageEvents(db, [
        {
          ts,
          source: "claude",
          agent: "claude-code",
          model,
          requested_effort: effort,
          input_tokens: tokensM * 1_000_000,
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
  };

  beforeEach(() => {
    withStore((db) => {
      upsertModelRate(db, {
        model: "model-b",
        input_per_m: 1,
        output_per_m: 1,
        cache_read_per_m: 1,
        cache_write_per_m: 1,
      });
    }, store);
  });

  it("keys on (model, effort) — effort is a choice, not a model property", () => {
    arm("model-a", "high", 2, daysAgo(40), "a1");
    delivery("proj@one", daysAgo(39));
    arm("model-a", "low", 3, daysAgo(38), "a2");
    delivery("proj@two", daysAgo(37));

    const rows = armPerformance("all", null, store);
    expect(rows.map((r) => r.arm).sort()).toEqual(["model-a / high", "model-a / low"]);
    expect(rows.find((r) => r.effort === "high")!.usd).toBeCloseTo(2, 2);
    expect(rows.find((r) => r.effort === "low")!.usd).toBeCloseTo(3, 2);
  });

  it("splits one delivery across arms by share and keeps dollars with the burner", () => {
    arm("model-a", "high", 7.5, daysAgo(40), "s1");
    arm("model-b", "high", 2.5, daysAgo(40) .replace("T12", "T13"), "s2");
    delivery("proj@split", daysAgo(39));

    const rows = new Map(armPerformance("all", null, store).map((r) => [r.arm, r]));
    expect(rows.get("model-a / high")!.n).toBeCloseTo(0.75, 2);
    expect(rows.get("model-b / high")!.n).toBeCloseTo(0.25, 2);
    expect(rows.get("model-a / high")!.usd).toBeCloseTo(7.5, 2);
    expect(rows.get("model-b / high")!.usd).toBeCloseTo(2.5, 2);
  });

  it("excludes pending deliveries from the rate but keeps their dollars", () => {
    arm("model-a", "high", 4, daysAgo(2), "p1");
    delivery("proj@young", daysAgo(1));

    const [row] = armPerformance("all", null, store);
    expect(row.n).toBe(0); // nothing settled
    expect(row.clean_rate).toBeNull();
    expect(row.usd).toBeCloseTo(4, 2); // money was still spent
  });

  it("buckets by dispersion, not by story points", () => {
    arm("model-a", "high", 1, daysAgo(40), "d1");
    delivery("proj@focused", daysAgo(39), {
      points: 8, // large SP — must NOT drive the bucket
      diff_stats_json: JSON.stringify({ files: ["src/a.ts", "src/b.ts"] }),
    });

    const [row] = armPerformance("all", null, store);
    expect(row.cells.Focused.n).toBeCloseTo(1, 2);
    expect(row.cells["Cross-cutting"].n).toBe(0);
  });

  it("frontier keeps only arms nothing else beats on both axes", () => {
    const rows = [
      { arm: "cheap-clean", reliable: true, cost_per_clean: 10, clean_rate: 0.9 },
      { arm: "pricey-dirty", reliable: true, cost_per_clean: 50, clean_rate: 0.5 },
      { arm: "pricey-cleanest", reliable: true, cost_per_clean: 80, clean_rate: 0.95 },
      { arm: "unreliable", reliable: false, cost_per_clean: 1, clean_rate: 1 },
    ] as ArmRow[];
    // pricey-dirty is beaten by cheap-clean on both axes; the two extremes
    // survive because neither dominates the other.
    expect(paretoFrontier(rows).sort()).toEqual(["cheap-clean", "pricey-cleanest"]);
  });
});

describe("costCurve coverage + floor", () => {
  it("reports how many settled deliveries the curve can speak for", () => {
    usage(1, daysAgo(40), "cv1");
    delivery("proj@covered", daysAgo(39));
    // A settled delivery with NO attributable usage (different repo, no
    // events) — the pre-telemetry era in miniature.
    delivery("proj@bare", daysAgo(38), { project: "silent-repo", ref: "silent-repo@x", tags: ["silent-repo"] });

    const { coverage } = costCurve("all", null, store, 10);
    expect(coverage).toEqual({ covered: 1, settled: 2 });
  });

  it("drops share-dust arms below one whole delivery", () => {
    usage(1, daysAgo(40), "fd1");
    delivery("proj@one", daysAgo(39));
    const { arms } = costCurve("all", null, store, 10);
    for (const a of arms) expect(a.n).toBeGreaterThanOrEqual(1);
  });
});

describe("pareto frontier (convex hull)", () => {
  it("drops arms beaten by a MIXTURE of two others, not just by a single arm", () => {
    // Kapoor A.1 / HAL Fig 2: the frontier is the convex hull, because you
    // can interpolate between two arms by using A p of the time and B (1-p).
    // `mid` is dominated by no single arm, but a 50/50 blend of cheap and
    // dear reaches $30 at 70% clean — strictly better than mid's 60%.
    const rows = [
      { arm: "cheap", reliable: true, cost_per_clean: 10, clean_rate: 0.4 },
      { arm: "mid", reliable: true, cost_per_clean: 30, clean_rate: 0.6 },
      { arm: "dear", reliable: true, cost_per_clean: 50, clean_rate: 1.0 },
    ] as ArmRow[];
    expect(paretoFrontier(rows).sort()).toEqual(["cheap", "dear"]);
  });

  it("keeps an arm that no mixture beats", () => {
    const rows = [
      { arm: "cheap", reliable: true, cost_per_clean: 10, clean_rate: 0.4 },
      { arm: "bulge", reliable: true, cost_per_clean: 30, clean_rate: 0.95 },
      { arm: "dear", reliable: true, cost_per_clean: 50, clean_rate: 1.0 },
    ] as ArmRow[];
    expect(paretoFrontier(rows).sort()).toEqual(["bulge", "cheap", "dear"]);
  });
});

describe("cost curve (SWE-Effi shape)", () => {
  it("reports the DISTRIBUTION, not just the mean", () => {
    // Three clean deliveries at $1, $2 and $9. The mean ($4) says nothing
    // about the shape; the curve says two thirds of the value arrives by $2.
    usage(1, daysAgo(40), "c1");
    delivery("proj@a", daysAgo(39));
    usage(2, daysAgo(38), "c2");
    delivery("proj@b", daysAgo(37));
    usage(9, daysAgo(36), "c3");
    delivery("proj@c", daysAgo(35));

    const cur = costCurve("all", null, store, 10);
    const arm = cur.arms.find((a) => a.arm.startsWith("model-a"))!;
    expect(arm.n).toBe(3);
    // R(b) is the cumulative share of deliveries that were clean at ≤ $b.
    expect(arm.at(0.5)).toBeCloseTo(0, 3);
    expect(arm.at(1)).toBeCloseTo(1 / 3, 3);
    expect(arm.at(2)).toBeCloseTo(2 / 3, 3);
    expect(arm.at(9)).toBeCloseTo(1, 3);
  });

  it("a delivery that was reworked never enters the numerator at any budget", () => {
    usage(1, daysAgo(40), "r1");
    delivery("proj@ok", daysAgo(39));
    usage(1, daysAgo(38), "r2");
    delivery("proj@bad", daysAgo(37));
    withStore((db) => setWorkUnitRework(db, "git", "proj@bad", "proj@fix"), store);

    const arm = costCurve("all", null, store, 10).arms[0];
    // Curve plateaus at the arm's clean rate — the failure drags the AUC
    // down for the whole remaining budget range.
    expect(arm.at(100)).toBeCloseTo(0.5, 3);
  });

  it("share-weights the numerator too — R(b) can never exceed 1", () => {
    // Two models split one delivery. Counting the delivery whole for each
    // while dividing by a share-weighted denominator sent R(b) to 651% on
    // real data; every earlier fixture was single-model so none caught it.
    withStore((db) => {
      upsertModelRate(db, {
        model: "model-b",
        input_per_m: 1,
        output_per_m: 1,
        cache_read_per_m: 1,
        cache_write_per_m: 1,
      });
      const n = insertUsageEvents(db, [
        {
          ts: daysAgo(40),
          source: "claude",
          agent: "claude-code",
          model: "model-b",
          input_tokens: 3_000_000,
          dedup_key: "mb1",
        },
      ]);
      if (n === 1) {
        const id = (
          db.prepare("SELECT id FROM usage_events WHERE dedup_key='mb1'").get() as { id: number }
        ).id;
        insertEventTags(db, id, ["proj"]);
      }
    }, store);
    usage(1, daysAgo(41), "ma1");
    delivery("proj@split", daysAgo(39));

    for (const arm of costCurve("all", null, store, 100).arms) {
      expect(arm.at(1e9)).toBeLessThanOrEqual(1.0000001);
      expect(arm.auc).toBeLessThanOrEqual(1.0000001);
    }
  });

  it("normalizes AUC to [0,1] against the cap", () => {
    // One clean delivery at $0 would resolve immediately and score 1.0.
    usage(0.000001, daysAgo(40), "z1");
    delivery("proj@free", daysAgo(39));
    const arm = costCurve("all", null, store, 10).arms[0];
    expect(arm.auc).toBeGreaterThan(0.99);
    expect(arm.auc).toBeLessThanOrEqual(1);
  });
});

describe("priceVsFirstPass join", () => {
  const arm = (arm: string, usd: number, clean: number, n: number): ArmRow =>
    ({
      arm,
      model: arm.split(" / ")[0],
      effort: null,
      n,
      clean_rate: n > 0 ? clean / n : null,
      usd,
      cost_per_clean: clean > 0 ? usd / clean : null,
      reliable: n >= 5,
      cells: {},
    }) as ArmRow;
  const gate = (model: string, ci_pass: number, ci_fail: number) => ({
    model,
    review_pass: 0,
    review_fail: 0,
    review_pass_rate: null,
    ci_pass,
    ci_fail,
    ci_pass_rate: ci_pass + ci_fail > 0 ? ci_pass / (ci_pass + ci_fail) : null,
  });

  it("aggregates arms to model level and joins CI gates", () => {
    const pts = priceVsFirstPass(
      [arm("gpt-5.5 / high", 60, 3, 10), arm("gpt-5.5 / low", 40, 2, 10), arm("claude-opus-5 / —", 500, 1, 8)],
      [gate("gpt-5.5", 17, 83), gate("claude-opus-5", 57, 43)],
    );
    const g = pts.find((p) => p.model === "gpt-5.5")!;
    // $100 over 5 clean across both efforts.
    expect(g.costPerClean).toBeCloseTo(20, 2);
    expect(g.ciRate).toBeCloseTo(0.17, 3);
    expect(g.ciN).toBe(100);
    expect(g.family).toBe("openai");
    const c = pts.find((p) => p.model === "claude-opus-5")!;
    expect(c.family).toBe("anthropic");
    expect(c.costPerClean).toBeCloseTo(500, 2);
  });

  it("drops models missing either axis or under the floors", () => {
    const pts = priceVsFirstPass(
      [
        arm("no-gates-model / —", 50, 5, 20),
        arm("tiny / —", 10, 1, 2), // under delivery floor
        arm("gpt-5.5 / high", 60, 3, 10),
      ],
      [gate("gpt-5.5", 10, 10), gate("gateless", 1, 1), gate("tiny", 9, 1), gate("few-gates", 1, 0)],
    );
    expect(pts.map((p) => p.model)).toEqual(["gpt-5.5"]);
  });

  it("marks every point's billing honestly — all major agents are flat-fee", () => {
    const pts = priceVsFirstPass(
      [arm("gpt-5.5 / high", 60, 3, 10), arm("claude-opus-5 / —", 500, 2, 8)],
      [gate("gpt-5.5", 10, 10), gate("claude-opus-5", 10, 10)],
    );
    // Measured 2026-08-07 in crew's ledger: claude $35,132 and codex $23,735
    // of list-priced spend are BOTH subscription-billed; only proxy traffic
    // is metered. Neither family's list dollars are cash.
    for (const p of pts) expect(p.listPriced).toBe(true);
  });
});

describe("costTrend", () => {
  it("buckets $/clean by week, pending-aware, gaps unfilled", () => {
    // Week A (old): $6 across two clean deliveries. Week B: pending only.
    usage(2, daysAgo(40), "w1");
    delivery("proj@a1", daysAgo(39));
    usage(4, daysAgo(38), "w2");
    delivery("proj@a2", daysAgo(37));
    usage(9, daysAgo(2), "w3");
    delivery("proj@young", daysAgo(1)); // pending — no rate for its week

    const weeks = costTrend("all", null, store);
    const settledWeeks = weeks.filter((w) => w.costPerClean !== null);
    expect(settledWeeks).toHaveLength(1);
    expect(settledWeeks[0].costPerClean).toBeCloseTo(3, 2); // $6 / 2 clean
    expect(settledWeeks[0].clean).toBe(2);
    // The pending week is present but refuses a rate.
    const pendingWeek = weeks.find((w) => w.pending > 0)!;
    expect(pendingWeek.costPerClean).toBeNull();
  });

  it("refuses a rate for any week that has not fully aged out", () => {
    // The failure this guards, seen live: a week held 414 deliveries, 401 of
    // them still inside the rework window. The numerator was the WHOLE week's
    // spend, the denominator only the 5 that had settled clean, and the chart
    // printed $2,020/clean beside an $86 KPI. A week is judgeable only once
    // its LAST delivery has aged out — weekStart + 2 windows, not one.
    // The discriminating case has to be built explicitly: a delivery that has
    // ITSELF settled, sitting in a week that has not finished aging. Fixed
    // day-offsets cannot guarantee that — which week a given offset lands in
    // depends on today's weekday.
    const lastWeekStart = new Date();
    lastWeekStart.setHours(0, 30, 0, 0);
    lastWeekStart.setDate(lastWeekStart.getDate() - 7);
    lastWeekStart.setDate(lastWeekStart.getDate() - ((lastWeekStart.getDay() + 6) % 7));
    const settledButRecentWeek = lastWeekStart.toISOString();

    usage(2, daysAgo(30), "p0");
    delivery("proj@old", daysAgo(30));
    usage(100, settledButRecentWeek, "p1");
    delivery("proj@midweek", settledButRecentWeek);
    usage(100, daysAgo(2), "p2");
    delivery("proj@young", daysAgo(2));

    const horizon = Date.now() - 2 * REWORK_WINDOW_DAYS * 86_400_000;
    for (const w of costTrend("all", null, store)) {
      const started = Date.parse(w.week + "T00:00:00");
      if (started > horizon) {
        expect(w.costPerClean, `week ${w.week} is too recent to judge`).toBeNull();
      }
    }
    // ...and a week well past the horizon still reports normally.
    const old = costTrend("all", null, store).find((w) => Date.parse(w.week + "T00:00:00") <= horizon);
    expect(old?.costPerClean).toBeCloseTo(2, 2);
  });

  it("a reworked delivery's dollars stay in its week's numerator", () => {
    usage(2, daysAgo(40), "r1");
    delivery("proj@ok", daysAgo(39));
    usage(6, daysAgo(39), "r2");
    delivery("proj@bad", daysAgo(38));
    withStore((db) => setWorkUnitRework(db, "git", "proj@bad", "proj@fix"), store);

    const wk = costTrend("all", null, store).find((w) => w.clean > 0)!;
    // $8 total that week ÷ 1 clean — failure-inclusive within the bucket.
    expect(wk.costPerClean).toBeCloseTo(8, 2);
  });
});

describe("role-weighted arm credit", () => {
  const WT = (node: string) =>
    `${process.env.HOME}/.skeleton-crew/worktrees/proj/p1v1-auto-${node}`;

  it("reweights per-arm n while leaving per-arm dollars raw", () => {
    // Equal tokens, equal dollars. model-a implemented; model-b planned.
    // Credit (n) splits 0.8/0.2 at planning weight 0.25 — dollars stay 50/50,
    // because the planner's tokens cost real money whoever gets the credit.
    withStore((db) => {
      // model-b needs its own rate or its dollars are legitimately $0 and
      // the "dollars stay raw" claim would be vacuous.
      upsertModelRate(db, {
        model: "model-b",
        input_per_m: 1,
        output_per_m: 1,
        cache_read_per_m: 1,
        cache_write_per_m: 1,
      });
      const seed = (model: string, dedup: string, cwd: string) => {
        insertUsageEvents(db, [
          {
            ts: daysAgo(40),
            source: "claude",
            agent: "claude-code",
            model,
            requested_effort: "high",
            input_tokens: 1_000_000,
            cwd,
            dedup_key: dedup,
          },
        ]);
        const id = (
          db.prepare("SELECT id FROM usage_events WHERE dedup_key = ?").get(dedup) as {
            id: number;
          }
        ).id;
        insertEventTags(db, id, ["proj"]);
      };
      seed("model-a", "rw1", WT("implementing"));
      seed("model-b", "rw2", WT("planning"));
    }, store);
    delivery("proj@rw", daysAgo(39));

    const arms = armPerformance("all", null, store);
    const a = arms.find((x) => x.arm.startsWith("model-a"))!;
    const b = arms.find((x) => x.arm.startsWith("model-b"))!;
    expect(a.n).toBeCloseTo(0.8, 4);
    expect(b.n).toBeCloseTo(0.2, 4);
    expect(a.usd).toBeCloseTo(1, 4);
    expect(b.usd).toBeCloseTo(1, 4);
  });
});

describe("timeToFix / deliveriesPerDay (moved from deliveryHealth)", () => {
  it("median is the true median — average of the middle pair on even n", () => {
    // Fix intervals: 10h and 30h → median 20h, not the upper 30h the old
    // deliveryHealth reported.
    usage(1, daysAgo(50), "m1");
    delivery("proj@u1", daysAgo(49));
    delivery("proj@f1", daysAgo(49).replace("T12", "T22"), { task_type: "fix", ref: "proj@f1" });
    withStore((db) => setWorkUnitRework(db, "git", "proj@u1", "proj@f1"), store);
    usage(1, daysAgo(40), "m2");
    delivery("proj@u2", daysAgo(40));
    delivery("proj@f2", daysAgo(39).replace("T12", "T18"), { task_type: "fix", ref: "proj@f2" });
    withStore((db) => setWorkUnitRework(db, "git", "proj@u2", "proj@f2"), store);

    const c = costOfOutput("all", null, store);
    expect(c.median_fix_hours).toBeCloseTo(20, 1);
  });

  it("deliveries/day divides by days covered", () => {
    usage(1, daysAgo(9), "d1");
    delivery("proj@d1", daysAgo(9));
    usage(1, daysAgo(8), "d2");
    delivery("proj@d2", daysAgo(8));
    const c = costOfOutput(30, null, store);
    expect(c.deliveries_per_day).toBeCloseTo(2 / 2, 1); // 2 deliveries over 2 covered days
  });
});
