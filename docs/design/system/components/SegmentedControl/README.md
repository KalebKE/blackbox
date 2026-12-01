A framed set of two or three mutually exclusive views.

Source: `.comparison-tabs` in `efficiency-timeline.tsx` (Efficiency · Spend · Work delivered) and `task-cost-comparison.tsx` (Models · Model combinations · Workflows; Cost / success · Cost predictability).

**Provide:** the options and the selected one; mark the selected button `aria-pressed="true"`.

- The frame is `border-tabs` at `radius-5` with `space-3` inset; the pressed segment is `surface-pressed` with `text-active`, others `text-secondary`.
- Switching a view changes what one panel plots, never the filters or the cohort. Persist the choice in the URL (`timeline=`, `view=`, `comparison_metric=`).
- The Workflows option appears only when registered workflows exist.
