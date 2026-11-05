import { describe, expect, it } from "vitest";
import {
  analyzeDashboard,
  efficiencyQuery,
  type Fact,
  type Snapshot,
} from "@/lib/deliveries/efficiency";
import { costDistribution, spendByMerge } from "@/lib/deliveries/insights";

function costs(n: number) {
  const c = {
    known_usd: n,
    total_usd: n as number | null,
    records: 1,
    missing_records: 0,
  };
  return {
    charged_usd: { ...c },
    marginal_usd: { ...c },
    api_equivalent_usd: { ...c },
  };
}
function fact(id: string, cost: number, patch: Partial<Fact> = {}): Fact {
  return {
    id,
    repo: "acme/app",
    title: id,
    urls: [],
    date: "2026-11-02T12:00:00Z",
    closed: true,
    merged: true,
    eligible: true,
    tier: "unverified",
    points: 3,
    hours: 4,
    low: 2,
    high: 6,
    scope: "component",
    type: "feature",
    workflow: "w",
    workflowIncomplete: true,
    costs: costs(cost),
    models: [{ key: "a", label: "a", costs: costs(cost) }],
    ...patch,
  };
}
const q = efficiencyQuery.parse({
  window: "all",
  timezone: "UTC",
  cohort: "comparable",
});
function snapshot(facts: Fact[]): Snapshot {
  return {
    generated_at: "2026-11-04",
    configuration: "test",
    configurations: ["test"],
    facts,
    unallocated: costs(0),
  };
}

describe("cost predictability", () => {
  it("uses all fully priced PR attempts, interpolates quantiles, and marks unsuccessful attempts", () => {
    const rows = [
      fact("a", 0),
      fact("b", 10),
      fact("c", 20),
      fact("d", 100, { merged: false, tier: "failed" }),
    ];
    expect(costDistribution(rows, q.basis, "merged")).toMatchObject({
      priced: 4,
      unpriced: 0,
      median: 15,
      unsuccessful_costs: [100],
      unknown_costs: [],
    });
    expect(costDistribution(rows, q.basis, "merged").p90).toBeCloseTo(76);
    expect(rows.map((f) => f.id)).toEqual(["a", "b", "c", "d"]);
  });
  it("excludes partial subtotals and separates unknown clean evidence from unsuccessful PRs", () => {
    const unknown = fact("unknown", 50),
      partial = fact("partial", 1, { merged: false });
    partial.costs.api_equivalent_usd.total_usd = null;
    partial.costs.api_equivalent_usd.missing_records = 2;
    const d = costDistribution(
      [
        fact("clean", 10, { tier: "verified-clean" }),
        fact("assisted", 20, { tier: "assisted-code" }),
        unknown,
        partial,
      ],
      q.basis,
      "clean",
    );
    expect(d).toEqual({
      priced: 3,
      unpriced: 1,
      median: 20,
      p90: 44,
      unsuccessful_costs: [20],
      unknown_costs: [50],
    });
    expect(costDistribution([partial], q.basis, "merged")).toMatchObject({
      median: null,
      p90: null,
      priced: 0,
      unpriced: 1,
    });
    expect(
      costDistribution([fact("zero", 0)], q.basis, "merged"),
    ).toMatchObject({ median: 0, p90: 0 });
  });
  it("uses complete PR cost once for single-model candidates and mixed-model workflows", () => {
    const f = fact("mixed", 100, {
      models: [
        { key: "a", label: "a", costs: costs(10) },
        { key: "b", label: "b", costs: costs(90) },
      ],
    });
    const d = analyzeDashboard(snapshot([f]), q).task_comparison;
    expect(d.models).toEqual([]);
    expect(d.combinations[0].cells[0].cost_distribution).toMatchObject({
      median: 100,
      p90: 100,
      priced: 1,
    });
  });
});

describe("delivery timeline breakdowns", () => {
  it("reconciles spend and work stacks with the existing totals and respects all global filters", () => {
    const rows = [
      fact("small", 10),
      fact("large", 20, { points: 9, hours: 12 }),
      fact("failed", 30, { merged: false, tier: "failed", points: null }),
      fact("other-repo", 500, { repo: "other/repo" }),
      fact("other-type", 500, { type: "bugfix" }),
      fact("other-scope", 500, { scope: "multiple-systems" }),
      fact("old", 500, { date: "2026-01-01T00:00:00Z" }),
      fact("open", 500, { closed: false }),
      fact("branch", 500, { eligible: false }),
      fact("unlinked", 500, { models: [] }),
    ];
    const d = analyzeDashboard(snapshot(rows), {
      ...q,
      repo: "acme/app",
      task_type: "feature",
      scope: "component",
      from: "2026-11-01",
      to: "2026-11-03",
    });
    expect(d.totals.known_cost).toBe(60);
    expect(d.totals.work_units).toBe(4);
    expect(d.totals.spend_by_outcome).toEqual({
      merged: { prs: 2, known_usd: 30, missing_records: 0 },
      unmerged: { prs: 1, known_usd: 30, missing_records: 0 },
      total_usd: 60,
      unmerged_share: 0.5,
    });
    const week = d.trend[0];
    expect(week.spend_by_outcome).toEqual(d.totals.spend_by_outcome);
    expect(week.work_by_size.filter((b) => b.deliveries)).toEqual([
      { bucket: "1–<2", work_units: 1, deliveries: 1 },
      { bucket: "2–<4", work_units: 3, deliveries: 1 },
    ]);
    expect(week.work_by_size.reduce((n, b) => n + b.work_units, 0)).toBe(
      week.work_units,
    );
    const narrowed = analyzeDashboard(snapshot(rows), {
      ...q,
      bucket: "2–<4",
      model: "a",
      repo: "acme/app",
      task_type: "feature",
      scope: "component",
      period: "2026-11-02",
    });
    expect(narrowed.totals.spend_by_outcome.total_usd).toBe(20);
  });
  it("does not reinterpret merged PRs as unmerged when the success criterion is verified clean", () => {
    const rows = [
      fact("clean", 10, { tier: "verified-clean" }),
      fact("assisted", 20, { tier: "assisted-code" }),
      fact("unknown", 30),
      fact("pending", 40, { tier: "pending" }),
      fact("unmerged", 5, { merged: false, tier: "failed" }),
    ];
    const d = analyzeDashboard(snapshot(rows), { ...q, success: "clean" });
    expect(d.totals.spend_by_outcome.merged.known_usd).toBe(60);
    expect(d.totals.spend_by_outcome.unmerged.known_usd).toBe(5);
    expect(
      d.trend[0].work_by_size.reduce((sum, b) => sum + b.work_units, 0),
    ).toBe(1);
  });
  it("preserves missing-price and unsized-work distinctions and uses selected-model cost attribution", () => {
    const partial = fact("partial", 3, {
      models: [
        { key: "a", label: "a", costs: costs(1) },
        { key: "a", label: "a", costs: costs(2) },
        { key: "b", label: "b", costs: costs(10) },
      ],
    });
    partial.costs.api_equivalent_usd.total_usd = null;
    const d = analyzeDashboard(
      snapshot([partial, fact("unsized", 7, { points: null })]),
      { ...q, cohort: "all" },
    );
    expect(d.totals.spend_by_outcome).toMatchObject({
      total_usd: null,
      unmerged_share: null,
      merged: { known_usd: 10, missing_records: 1 },
    });
    expect(d.trend[0].unscored_successes).toBe(1);
    expect(spendByMerge([partial], q.basis, "a")).toMatchObject({
      total_usd: 3,
      merged: { prs: 1, known_usd: 3 },
    });
    expect(spendByMerge([], q.basis).unmerged_share).toBeNull();
  });
  it("keeps a genuine calendar gap empty and buckets closure dates in the selected timezone", () => {
    const d = analyzeDashboard(
      snapshot([
        fact("before", 10, { date: "2026-11-02T01:00:00Z" }),
        fact("after", 10, { date: "2026-11-16T12:00:00Z" }),
      ]),
      { ...q, timezone: "America/Los_Angeles" },
    );
    expect(d.trend.map((t) => t.date)).toEqual([
      "2026-10-26",
      "2026-11-02",
      "2026-11-09",
      "2026-11-16",
    ]);
    expect(d.trend[1]).toMatchObject({ n: 0, work_units: 0 });
    expect(d.trend[1].work_by_size.every((b) => b.work_units === 0)).toBe(true);
  });
});
