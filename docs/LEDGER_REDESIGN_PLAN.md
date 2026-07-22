# Ledger Redesign Plan

**File:** `apps/crew_web/lib/crew/web/live/ledger_live.ex`
**Route:** `/ledger` (currently mislabeled "Stores" — fixed in this round)

## Context

R30 made the pipeline stateful and learning. The 5 facts that
drove that round (52% spend on never-merging WIs, v2 merge rate
12pp below v1, cycles 3-5 at 12% merge, sonnet at $23.94/merge vs
opus at $14.68, 162→101→7 retry cliff) are exactly the questions
the operator now needs to see at a glance every morning. The
current ledger is structurally incoherent: a giant hero card
mixed with provider-parity diagnostics, then a throughput card
that re-shows merges in a different unit, then two cost tables
that don't intersect with the success-rate question at all.

**Redesign rule:** every section answers one question the
operator actually asked this week. Diagnostics get a single
collapsed appendix at the bottom; strategic surface gets the top
80% of the page.

## Information architecture

Top-down, in order of decision-leverage:

1. **Headline strip** — 6 hero metrics, single row.
   Total spend 7d, RTK savings 7d, cost-per-merged-PR, fleet
   rework rate, fleet success rate, tokens/SP 7d.
2. **Vendor split** — Claude vs Codex 14-day stacked daily.
3. **Per-model token usage table** — every model (14d).
4. **Model × complexity success matrix** — heatmap-shaded HTML
   table. The keystone view.
5. **Rework rate per model** — horizontal bars, sorted desc.
6. **Tokens-per-SP daily** — Claude + Codex side-by-side bars.
7. **Story points per hour** — 3 windows + 14-day sparkline.
8. **RTK savings** — actual vs without RTK stacked daily
   (demoted from top).
9. **Diagnostics appendix** — collapsed `<.tabs>` for parity,
   per-repo, per-node, cache, gaps.

## New queries (all in `apps/crew_core/lib/crew/queries.ex`)

1. `vendor_daily_breakdown(days \\ 14)`
2. `model_breakdown(window \\ :d14)` — full per-model row
3. `model_complexity_matrix(window_days \\ 14)` — pivots
   `AgentPerformance.summary` across all 5 buckets
4. `rework_rate_by_model(window_days \\ 14)`
5. `fleet_rework_rate(window \\ :d7)` — scalar for headline
6. `claude_daily_tokens(days \\ 14)`

## New components (in `apps/crew_web/lib/crew/web/components/core_components.ex`)

- `<.stacked_bar_daily>` — 14-day stacked SVG bars (vendors)
- `<.success_matrix>` — model × complexity tone-shaded HTML table

## Anti-patterns (do NOT do)

- No JS charting library. Inline SVG + tone classes only.
- No new metrics beyond the operator's stated list.
- No diagnostics above strategy.
- No metric repeated in different units across cards.
- No tabs/toggles within sections (one window per chart).
- No curation — show every model that hit the pipeline.
- No empty-cell skipping in the matrix (blank IS information).

## Implementation order

Single PR — coherent dashboard rewrite, not drip-fed:

1. Rename `:stores` → `:ledger` (page title, current_page,
   layout sidebar)
2. New queries (model_breakdown, matrix, rework, fleet_rework,
   vendor_daily, claude_daily)
3. New components (stacked_bar_daily, success_matrix)
4. Rewrite `ledger_live.ex` render/3 in 9 sections
5. CSS for new tone classes
6. Tests for new queries
7. Manual smoke render in dev

## Verification

- `/ledger` page title reads "Ledger"
- `grep -r ':stores' apps/crew_web/` returns no matches
- Headline strip: 6 hero metrics, single row, tone pills
- Per-model table: every model with cost, sessions, merge rate, $/merge
- Matrix: model rows × xs/s/m/l/xl cols, tone-shaded, sample-size subscript
- Rework bars: per-model rate sorted desc
- Diagnostics: collapsed at bottom in `<.tabs>`
