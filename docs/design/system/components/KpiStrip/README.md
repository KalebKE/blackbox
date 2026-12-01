Five headline numbers in one bordered strip.

Source: `.efficiency-kpis` in `src/app/page.tsx`.

**Provide:** cost per successful work unit, compared work units, compared PR cost, fleet cost (labelled by cost basis, for example "Fleet API-equivalent") and the merge rate (or clean rate with verified clean selected).

- Labels are `kpi-label` in capitals in `text-label`; values are `kpi-value`. Five equal columns, two below 900px, separated by `border-kpi`.
- Prefix a total with "≥" when prices are missing, and show "—" when a value can't be computed. Explain each card in its `title` tooltip.
- Keep it to these five. Each card answers a different question; don't repeat a metric in another unit.
