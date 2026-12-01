# States

The mark with its peak bar colored by spend state, at 24px. Each file carries its own title for screen readers.

- `ledger-nominal.svg` — peak `bb-peak` (#8b5cf6).
- `ledger-improving.svg` — peak `bb-pass` (#35c98f).
- `ledger-elevated.svg` — peak `bb-warn` (#d9a62e).
- `ledger-over-budget.svg` — peak `bb-fail` (#ff5f56).
- `ledger-no-data.svg` — all four bars `bb-bar-idle` (#2e353d).

In the app, prefer the `LedgerIcon` component, which reads the `--bb-*` tokens so the light values apply on light grounds.
