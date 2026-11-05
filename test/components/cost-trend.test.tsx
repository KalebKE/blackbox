import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CostTrendChart } from "@/components/charts";

function render(weeks: Parameters<typeof CostTrendChart>[0]["weeks"]): string {
  return renderToStaticMarkup(<CostTrendChart weeks={weeks} />);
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
});
