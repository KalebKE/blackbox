import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CostTrendChart } from "@/components/charts";

type Props = Parameters<typeof CostTrendChart>[0];
function render(weeks: Props["weeks"], current?: Props["current"]): string {
  return renderToStaticMarkup(<CostTrendChart weeks={weeks} current={current} />);
}
const measured = [
  { week: "2026-07-13", costPerClean: 48.89 },
  { week: "2026-07-20", costPerClean: 53.3 },
  { week: "2026-07-27", costPerClean: 66.05 },
];

describe("CostTrendChart", () => {
  it("does not infer a measurement for an empty trailing period", () => {
    const svg = render([...measured, { week: "2026-08-03", costPerClean: null }]);
    expect(svg.match(/<circle/g)).toHaveLength(3);
    expect(svg).toContain("$66");
  });
  it("breaks the line across missing cost coverage", () => {
    const svg = render([measured[0], { week: "2026-07-20", costPerClean: null }, measured[2]]);
    expect(svg.match(/<circle/g)).toHaveLength(2);
    expect(svg).not.toContain("<polyline");
  });
  it("retains measured values and uses an explicit empty state", () => {
    expect(render(measured)).toContain("$66");
    expect(render([])).toContain("no comparable deliveries in this window");
  });
  it("labels the in-progress period by name instead of its start date", () => {
    const svg = render(measured, { week: "2026-07-27", label: "This week" });
    expect(svg).toContain(">This week</text>");
    expect(svg).not.toContain(">7/27</text>");
    expect(render(measured)).toContain(">7/27</text>");
  });
  it("drops a date tick that would collide with the in-progress label", () => {
    const days = Array.from({ length: 40 }, (_, i) => ({
      week: new Date(Date.UTC(2026, 9, 10 + i)).toISOString().slice(0, 10),
      costPerClean: 5,
    }));
    // 2026-11-16 is a Monday tick; 2026-11-18 is two days (~55px) later.
    const svg = render(days, { week: "2026-11-18", label: "Today" });
    expect(svg).toContain(">Today</text>");
    expect(svg).not.toContain(">11/16</text>");
  });
  it("keeps the coverage strip clear of its label", () => {
    const weeks = Array.from({ length: 25 }, (_, i) => ({
      week: new Date(Date.UTC(2026, 5, 15 + 7 * i)).toISOString().slice(0, 10),
      costPerClean: 2,
      coverage: "1/1 PRs compared",
      coverageCount: 1,
      totalCount: 1,
    }));
    const svg = render(weeks);
    // "Coverage" ends at x=54 (padL 62 minus 8); no coverage bar may start left of the plot.
    const strip = svg.slice(svg.indexOf('aria-label="PR coverage"'));
    const xs = [...strip.matchAll(/<rect x="([\d.-]+)"/g)].map((m) => Number(m[1]));
    expect(xs.length).toBe(50);
    expect(Math.min(...xs)).toBeGreaterThanOrEqual(62);
  });
});
