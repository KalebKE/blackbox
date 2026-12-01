The blackbox mark: four spend bars on a shared baseline, with the outlier lit to show burn state.

Source: `src/components/ledger-icon.tsx` (`LedgerIcon`), plus the static SVGs in `public/icons/`.

**Provide:** `size` in px (default 24), `burn` — `nominal` | `improving` | `elevated` | `over_budget` | `no_data` (default `nominal`), and an accessible `title`.

- Use it at 22px in the top navigation (currently with `burn="no_data"`), at 24px as a status glyph, and on `bb-tile` for app icons.
- Only the peak bar changes color. The three short bars stay `bb-bar` (all four become `bb-bar-idle` with no data).
- Don't redraw, stretch or reorder the bars, and don't add a fifth state; the geometry is frozen.
