Per-PR cost spread for each ranked candidate: median, 90th percentile, unsuccessful and unknown outcomes.

Source: `src/components/cost-spread.tsx`, shown when the ranking is switched to Cost predictability.

**Provide:** a cost distribution per candidate (median, P90, unsuccessful costs, unknown-outcome costs, priced and unpriced counts), the candidate color and a shared maximum.

- On a `spread-track` baseline, a 4px bar in the candidate's color runs from the filled median dot to the open P90 ring. Unsuccessful PRs are `accent-orange` "×" marks below; unknown outcomes are `text-secondary` "◇" marks.
- All rows share one scale, stated above them ("Per-PR cost · shared scale $0–$20.00 · ordered by cost per success"). Order stays the same as the cost-per-success ranking.
- With no priced PRs, show "—" and "No priced PRs".
