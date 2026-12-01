Every qualifying model's cost per successful PR across the task-size buckets.

Source: the `task-cost-overview` chart in `src/components/task-cost-comparison.tsx`.

**Provide:** bucket labels and, per candidate, cost per success in each bucket where it qualifies.

- One line per candidate in its name-hashed color; adjacent qualified buckets connect, isolated ones are dots. The selected bucket is a `surface-band` column and its axis label turns `text-axis-active`.
- Buckets with no qualifier say "No qualifier" instead of plotting zero.
- Hover or focus a point for the tooltip: candidate name in its color, then "bucket units · $x / success". The tooltip is `surface-tooltip`, `border-tooltip`, `radius-5`, `shadow-tooltip`, `tooltip-width` wide.
- Caption: "↓ lower is better · all qualifying models". The legend lists every plotted candidate with a `radius-dot` swatch.
