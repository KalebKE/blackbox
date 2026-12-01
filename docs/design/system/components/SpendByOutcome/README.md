PR spend per period split into merged and closed-unmerged work, with work units delivered on a second axis.

Source: the `spend-outcomes` panel in `src/components/efficiency-timeline.tsx`.

**Provide:** per period, merged and closed-unmerged known spend, missing-price counts, and delivered work units (or null when unmeasured).

- Bars stack `series-merged` under `series-unmerged`. The closed-unmerged total and its share of spend sit at the top right in `unmerged-total` / `accent-amber`.
- Work units delivered is a 2px `series-work` line with dots on its own right-hand axis, labelled "Work units delivered (right axis)". Unmeasured periods break the line.
- Bars with missing prices show known spend only and carry the `hatch` overlay; the legend then notes the unpriced record count. This split always uses actual merge state, even when the page measures verified-clean success.
