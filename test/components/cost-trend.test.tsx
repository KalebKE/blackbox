import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CostTrendChart } from "@/components/charts";

/**
 * The trailing week can never have a rate: every delivery in it is younger
 * than the rework verifier's window. Rendering that week as a bare axis tick
 * with no point is indistinguishable from a chart that stopped updating —
 * which is exactly how it was read the first time it appeared.
 */
function render(weeks: Parameters<typeof CostTrendChart>[0]["weeks"]): string {
  return renderToStaticMarkup(<CostTrendChart weeks={weeks} />);
}

const settled = [
  { week: "2026-07-13", costPerClean: 48.89, clean: 50, pending: 0 },
  { week: "2026-07-20", costPerClean: 53.3, clean: 115, pending: 0 },
  { week: "2026-07-27", costPerClean: 66.05, clean: 148, pending: 35 },
];

describe("CostTrendChart pending week", () => {
  it("says how many deliveries are still ripening and when they can be judged", () => {
    const svg = render([...settled, { week: "2026-08-03", costPerClean: null, clean: 0, pending: 337 }]);
    expect(svg).toContain("337");
    // A week starting 8/3 is judgeable once its LAST delivery has aged out:
    // seven days of deliveries plus the seven-day rework window.
    expect(svg).toContain("8/17");
  });

  it("does not claim a value for the pending week", () => {
    const svg = render([...settled, { week: "2026-08-03", costPerClean: null, clean: 0, pending: 337 }]);
    // The last plotted value stays the last SETTLED one; nothing is
    // extrapolated forward into the unjudged week.
    const dots = svg.match(/<circle/g) ?? [];
    expect(dots).toHaveLength(3);
    expect(svg).toContain("$66");
  });

  it("stays quiet when the trailing week is merely empty, not pending", () => {
    // No deliveries at all is a different story from deliveries not yet
    // judgeable, and must not be dressed up as one.
    const svg = render([...settled, { week: "2026-08-03", costPerClean: null, clean: 0, pending: 0 }]);
    expect(svg).not.toContain("ripening");
  });

  it("renders without a pending week at all", () => {
    expect(render(settled)).toContain("$66");
  });
});
