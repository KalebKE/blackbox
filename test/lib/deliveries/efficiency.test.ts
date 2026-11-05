import { describe, it, expect } from "vitest";
import {
  analyze,
  analyzeDashboard,
  bucket,
  efficiencyQuery,
  period,
  scoreProfileSchema,
  workUnits,
  type Fact,
  type Snapshot,
} from "@/lib/deliveries/efficiency";
import type { CostTotal } from "@/lib/deliveries/economics";
import { workflowHash } from "@/lib/deliveries/economics";
const p = scoreProfileSchema.parse({});
const cost = (n: number): CostTotal => ({
  known_usd: n,
  total_usd: n,
  missing_records: 0,
  records: 1,
});
const costs = (n: number) => ({
  charged_usd: cost(n),
  marginal_usd: cost(n),
  api_equivalent_usd: cost(n),
});
function fact(id: string, patch: Partial<Fact> = {}): Fact {
  return {
    id,
    repo: "acme/app",
    title: id,
    urls: ["https://github.com/acme/app/pull/1"],
    date: "2026-11-01T12:00:00Z",
    tier: "unverified",
    closed: true,
    merged: true,
    eligible: true,
    points: 3,
    hours: 4,
    low: 2,
    high: 8,
    scope: "component",
    type: "feature",
    workflow: "pipeline-v1",
    workflowIncomplete: false,
    costs: costs(10),
    models: [
      { key: "cheap", label: "cheap", costs: costs(2) },
      { key: "strong", label: "strong", costs: costs(8) },
    ],
    ...patch,
  };
}
function snapshot(facts: Fact[]): Snapshot {
  return {
    generated_at: "2026-11-04T00:00:00Z",
    configuration: "assessor-v1",
    configurations: ["assessor-v1"],
    facts,
    unallocated: costs(100),
  };
}
const q = efficiencyQuery.parse({ window: "all", timezone: "UTC" });
describe("work efficiency", () => {
  it("shows total PR activity and empty cost coverage instead of losing unlinked weeks", () => {
    const d = analyze(
      snapshot([
        fact("unlinked", { date: "2026-07-06T12:00:00Z", models: [] }),
        fact("linked", { date: "2026-07-20T12:00:00Z" }),
      ]),
      q,
    );
    expect(d.activity_trend).toEqual([
      { date: "2026-07-06", total: 1, linked: 0 },
      { date: "2026-07-13", total: 0, linked: 0 },
      { date: "2026-07-20", total: 1, linked: 1 },
    ]);
    expect(d.trend[0].efficiency).toBeNull();
    expect(d.trend[2].efficiency).toBe(10);
  });
  it("keeps fixed anchors, boundaries and versioned scores", () => {
    expect(workUnits(3, 4, p)).toBe(1);
    expect(bucket(0.5, p)).toBe("0.5–<1");
    expect(bucket(16, p)).toBe("16+");
    expect(() => scoreProfileSchema.parse({ buckets: [2, 1] })).toThrow();
  });
  it("gives full shared credit and own spend but one workflow/fleet credit", () => {
    const d = analyze(snapshot([fact("a")]), q);
    expect(d.models.map((m) => [m.key, m.work_units, m.efficiency])).toEqual([
      ["cheap", 1, 2],
      ["strong", 1, 8],
    ]);
    expect(d.totals.efficiency).toBe(10);
    expect(d.workflows[0].work_units).toBe(1);
    expect(d.models[0].shared).toBe(1);
  });
  it("retains all failure costs and calculates ratio of sums", () => {
    const d = analyze(
      snapshot([
        fact("a"),
        fact("b", { points: 9, hours: 12 }),
        fact("failed", { merged: false, tier: "failed", costs: costs(20) }),
      ]),
      q,
    );
    expect(d.totals.work_units).toBe(4);
    expect(d.totals.efficiency).toBe(10);
    expect(d.totals.success_rate).toBeCloseTo(2 / 3);
  });
  it("keeps unknown clean evidence out of outcomes without dropping settled cost", () => {
    const d = analyze(
      snapshot([fact("a"), fact("b", { tier: "verified-clean" })]),
      { ...q, success: "clean" },
    );
    expect(d.totals.outcomes).toBe(1);
    expect(d.totals.unknown).toBe(1);
    expect(d.totals.known_cost).toBe(20);
    expect(d.totals.work_units).toBe(1);
  });
  it("keeps missing sizing and price visible, excludes open work and other branches", () => {
    const bad = costs(3);
    bad.api_equivalent_usd = {
      ...cost(3),
      total_usd: null,
      missing_records: 1,
    };
    const d = analyze(
      snapshot([
        fact("a", { points: null, costs: bad }),
        fact("open", { closed: false }),
        fact("branch", { eligible: false }),
      ]),
      q,
    );
    expect(d.totals.efficiency).toBeNull();
    expect(d.totals.unscored_successes).toBe(1);
    expect(d.coverage.unbucketed).toBe(1);
    expect(d.totals.n).toBe(1);
    expect(d.coverage.open_spend.known_usd).toBe(10);
  });
  it("aligns timezone weeks, parses empty HTML fields and isolates score versions", () => {
    expect(
      period("2026-11-02T01:00:00Z", { ...q, timezone: "America/Los_Angeles" }),
    ).toBe("2026-10-26");
    expect(efficiencyQuery.parse({ from: "", repo: "" }).repo).toBeUndefined();
    expect(() =>
      analyze(snapshot([]), { ...q, score_version: "wrong" }),
    ).toThrow();
  });
  it("deduplicates same-model arms and filters drilldowns", () => {
    const a = fact("a");
    a.models.push({ ...a.models[0], costs: costs(1) });
    const d = analyze(snapshot([a]), { ...q, model: "cheap", bucket: "1–<2" });
    expect(d.models).toHaveLength(1);
    expect(d.models[0].work_units).toBe(1);
    expect(d.models[0].efficiency).toBe(3);
    expect(d.facts).toHaveLength(1);
    expect(d.totals.known_cost).toBe(3);
    expect(d.trend[0].known_cost).toBe(3);
    expect(d.workflows[0].known_cost).toBe(10);
  });
  it("exposes an explicit comparable cohort without treating missing costs as zero", () => {
    const unknown = costs(3);
    unknown.api_equivalent_usd = {
      ...cost(3),
      total_usd: null,
      missing_records: 1,
    };
    const s = snapshot([
      fact("priced"),
      fact("unknown", { costs: unknown }),
      fact("failed", {
        merged: false,
        tier: "failed",
        points: null,
        costs: costs(5),
      }),
    ]);
    expect(analyze(s, q).totals.efficiency).toBeNull();
    const d = analyze(s, { ...q, cohort: "comparable" });
    expect(d.totals.n).toBe(2);
    expect(d.totals.known_cost).toBe(15);
    expect(d.totals.work_units).toBe(1);
    expect(d.filters.cohort).toBe("comparable");
  });
  it("counts fleet spend independently of PR comparison gates and includes unallocated usage", () => {
    const s = snapshot([fact("one")]);
    s.spend = [
      { day: "2026-11-01", model: "cheap", costs: costs(4) },
      { day: "2026-10-01", model: "other", costs: costs(100) },
    ];
    const d = analyze(s, { ...q, from: "2026-11-01", cohort: "comparable" });
    expect(d.coverage.fleet.known_usd).toBe(4);
    expect(d.totals.known_cost).toBe(10);
    expect(d.coverage.fleet.calendar_scoped).toBe(true);
    expect(analyze(s, q).coverage.fleet.known_usd).toBe(104);
  });
  it("shows unassessed failures in the heatmap instead of hiding their outcomes", () => {
    const d = analyze(
      snapshot([
        fact("good"),
        fact("failed", { merged: false, tier: "failed", points: null }),
      ]),
      q,
    );
    const cell = d.heatmap[0].cells.find((c) => c.bucket === "Unsized")!;
    expect(cell.outcomes).toBe(1);
    expect(cell.successes).toBe(0);
    expect(d.buckets).toContain("Unsized");
    expect(
      analyze(
        snapshot([
          fact("good"),
          fact("failed", { merged: false, tier: "failed", points: null }),
        ]),
        { ...q, bucket: "Unsized" },
      ).facts,
    ).toHaveLength(1);
  });
  it("canonicalizes workflow snapshots and rejects inline credentials", () => {
    expect(workflowHash({ b: 2, a: 1 })).toBe(workflowHash({ a: 1, b: 2 }));
    expect(() => workflowHash({ api_key: "unsafe" })).toThrow();
  });
});

describe("dashboard analysis contract", () => {
  it.each(["all", "comparable"] as const)(
    "preserves displayed results for the %s cohort without legacy panels",
    (cohort) => {
      const missing = costs(3);
      missing.api_equivalent_usd = {
        ...cost(3),
        total_usd: null,
        missing_records: 1,
      };
      const s = snapshot([
        fact("mixed"),
        fact("failed", { merged: false, tier: "failed", points: null }),
        fact("unpriced", { costs: missing }),
        fact("unlinked", { models: [] }),
        fact("clean", { tier: "verified-clean" }),
      ]);
      for (const success of ["merged", "clean"] as const) {
        const filters = { ...q, cohort, success };
        const api = analyze(s, filters),
          dashboard = analyzeDashboard(s, filters);
        for (const key of [
          "models",
          "workflows",
          "heatmap",
          "workflow_heatmap",
        ]) {
          expect(api).toHaveProperty(key);
          expect(dashboard).not.toHaveProperty(key);
        }
        expect(dashboard).toEqual(
          Object.fromEntries(
            Object.entries(api).filter(
              ([key]) =>
                ![
                  "models",
                  "workflows",
                  "heatmap",
                  "workflow_heatmap",
                ].includes(key),
            ),
          ),
        );
        expect(dashboard.task_comparison.coverage.total).toBe(5);
      }
    },
  );
});
