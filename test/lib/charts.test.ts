import { describe, expect, it } from "vitest";
import { weekTicks } from "@/components/charts";
import {CostTrendChart} from '@/components/charts';import {renderToStaticMarkup} from 'react-dom/server';import {createElement} from 'react';

it('shows PR coverage alongside a trend and exposes sample counts on measured points',()=>{
 const html=renderToStaticMarkup(createElement(CostTrendChart,{weeks:[{week:'2026-06-29',costPerClean:5,totalCount:36,coverageCount:1,coverage:'1/36 PRs compared'}]}));
 expect(html).toContain('aria-label="PR coverage"');expect(html).toContain('1/36 PRs compared');
 expect(html).toContain('$5.00 · 1/36 PRs compared');
});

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
