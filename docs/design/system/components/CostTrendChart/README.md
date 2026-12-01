Cost per successful work unit over time, with PR coverage underneath.

Source: `EfficiencyTimeline` (Efficiency and Spend views) and `CostTrendChart` in `src/components/charts.tsx`.

**Provide:** one row per period with `week`, `costPerClean` (or spend), a link, a coverage sentence, compared and total PR counts, and the in-progress period (`current`).

- One `series-trend` line with dots and the latest value labelled at the end. Gridlines `chart-grid`, axis text `text-faint`.
- A period with no comparable PRs shows "?" and breaks the line. The coverage strip fills each period by compared / total PRs in `accent-blue` over `chart-track`.
- Label the newest period "This week" or "Today" and drop any date tick that would collide with it.
- Caption: "↓ lower is better · ? no comparable PRs" (Spend view: "Selected PR cost · ? no complete price").
