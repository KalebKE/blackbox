Seven buttons that choose the task-size bucket for the comparison below.

Source: `.task-size-picker` in `src/components/task-cost-comparison.tsx`.

**Provide:** the bucket labels from the scoring profile (`<0.5` … `16+`) and how many candidates qualify in each.

- Each button shows the bucket in `picker-value` and "work units · N qualify" in `micro`. The selected bucket is `surface-selected` with `border-selected`.
- Seven columns, four below 1000px, three below 600px. Keep empty buckets visible with "0 qualify"; an empty bucket is information.
