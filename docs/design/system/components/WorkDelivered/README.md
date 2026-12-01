Successful work units per period, stacked by task size.

Source: `EfficiencyTimeline`, Work delivered view (`StackedTimeline` in `src/components/efficiency-timeline.tsx`).

**Provide:** per period, work units for each size bucket, the count of successful PRs without a size, and the success criterion.

- Stack `size-1` (smallest) through `size-7` (largest) from the baseline up; the legend reads "<0.5 units", "0.5–<1 units", and so on, with "Merged PRs" or "Verified-clean PRs" at the right.
- A period with unsized successes gets the `hatch` overlay and a "≥" label in `accent-amber`, because the bar is a lower bound.
- Hovering or focusing a bar writes the period's breakdown into the line under the chart.
