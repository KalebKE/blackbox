The qualifying models (or model combinations, or workflows) in one size bucket, ranked by cost per successful PR.

Source: `.bucket-ranking` in `src/components/task-cost-comparison.tsx`.

**Provide:** per candidate, its label, cost per success, success count and outcomes, PR count, and whether it qualifies (default: at least 90% observed success and 10 known outcomes).

- Columns: rank, "Model / reasoning", "$ / success ↓" as a bar in the candidate's color at `cost-fill` over `surface-track`, "Success" as a percent over "n/N", and "PRs".
- Rows separate with `border-panel`, highlight with `surface-hover`, and expand to show evidence: successes, failures, spend, mean work units and a 95% Wilson interval.
- Candidates below the thresholds or missing evidence go in a collapsed "N more models · below thresholds / incomplete evidence" list at `cost-fill-unqualified`. A candidate missing prices stays visible with "Price needed" and "—".
