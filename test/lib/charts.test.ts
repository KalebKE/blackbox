import { describe, expect, it } from "vitest";
import { contiguousRuns, weekTicks } from "@/components/charts";

const T = (d: string) => Date.parse(d + "T00:00:00Z");
const WEEK_MS = 7 * 86400 * 1000;

describe("weekTicks", () => {
  // 1240px chart, ~1030px of plot area
  const wide = 1030 / (7 * WEEK_MS);

  it("emits one tick per week across the span, on week boundaries", () => {
    const ticks = weekTicks(T("2026-06-22"), T("2026-08-03"), wide);
    expect(ticks[0]).toBe("2026-06-22");
    expect(ticks).toContain("2026-08-03");
    // every tick is exactly a week apart
    for (let i = 1; i < ticks.length; i += 1) {
      expect(T(ticks[i]) - T(ticks[i - 1])).toBe(WEEK_MS);
    }
  });

  it("thins ticks when weeks would be closer than the minimum spacing", () => {
    // a year of weeks in the same pixel budget: labels must not be per-week
    const narrow = 1030 / (52 * WEEK_MS);
    const ticks = weekTicks(T("2026-01-05"), T("2026-12-28"), narrow);
    expect(ticks.length).toBeLessThan(20);
    // still on week boundaries, just every Nth
    const stepMs = T(ticks[1]) - T(ticks[0]);
    expect(stepMs % WEEK_MS).toBe(0);
  });

  it("returns a single tick for a single-week span", () => {
    expect(weekTicks(T("2026-07-06"), T("2026-07-06"), wide)).toEqual(["2026-07-06"]);
  });
});

const wk = (week: string) => ({ week, pct: 0, n: 100 });

describe("contiguousRuns", () => {
  it("keeps adjacent weeks in one run", () => {
    const runs = contiguousRuns([wk("2026-07-06"), wk("2026-07-13"), wk("2026-07-20")]);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toHaveLength(3);
  });

  it("breaks the run where a week is missing", () => {
    // 06-22 → 08-03 is six weeks apart; the old code drew one straight line
    // across it and called it a trend.
    const runs = contiguousRuns([wk("2026-06-22"), wk("2026-08-03")]);
    expect(runs.map((r) => r.map((x) => x.week))).toEqual([["2026-06-22"], ["2026-08-03"]]);
  });

  it("splits a series into multiple runs around an interior gap", () => {
    const runs = contiguousRuns([
      wk("2026-06-22"),
      wk("2026-06-29"),
      wk("2026-07-20"),
      wk("2026-07-27"),
    ]);
    expect(runs.map((r) => r.length)).toEqual([2, 2]);
  });

  it("handles a single point and an empty series", () => {
    expect(contiguousRuns([wk("2026-07-06")]).map((r) => r.length)).toEqual([1]);
    expect(contiguousRuns([])).toEqual([]);
  });
});
