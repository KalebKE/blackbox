# blackbox design system

This folder is the design system for the blackbox dashboard, kept as plain files so agents and contributors can read it from the repository.

- `tokens.json`: every color, type style, spacing step, radius, shadow, size and opacity, each with a usage note. The color tokens use the same names as the CSS custom properties in `src/app/globals.css`.
- `components/<Name>/README.md`: when to use each dashboard pattern, what it needs, and the tokens it uses. `components/<Name>/preview.html` is a static rendition of it, captured from the running dashboard; it expects the tokens and `components/bundle.css` to be loaded first.
- `components/bundle.css`: the dashboard stylesheet with its colors pointed at the tokens. `components/bundle.js` has two helpers, `ledgerIcon` and `candidateColor`.
- `assets/`: the mark, favicons, burn-state icons and interface glyphs, each folder with a README. The font files named in `tokens.json` are in `public/fonts/`.

blackbox is a flight recorder for coding agents. It records what agents spend, ties that spend to the pull requests they produced, and reports what a successful unit of work costs. The interface is a dark instrument panel: near-black ground, hairline rules, one monospace family, and color spent only where it carries data.

## Content fundamentals

The product names itself in lowercase: **blackbox**, with **flight recorder** as its subtitle. Page and panel titles are sentence case in the source ("Cost per work unit over time") and the panel style sets them in capitals. Copy is terse, factual and written for an engineer reading numbers; there is no "you", no exclamation marks and no emoji.

- Name the unit every time. Write "$ / work unit", "$ / success", "work units · 4 qualify", "1,533 priced PRs". A bare number is never a label.
- Give direction cues in the label itself: "↓ lower is better", "$ / work unit ↓".
- Join facts with a spaced middle dot: "1,533 priced PRs · 1,533 linked · 1,533 imported", "93% · 54/58".
- Keep captions to one line. Name what is missing instead of explaining it: "Price needed", "No qualifier", "2 more models · below thresholds / incomplete evidence", "No comparable PRs in this selection."
- Show unknowns honestly. An unknown value is "—", a gap in a line, or "?" over an empty period; a partial total is prefixed "≥". Never print $0 for a missing price.
- Call estimates estimates: "Historical estimates" sits beside every ranking. Never imply measured human time or time saved.
- Currency has two decimals ("$3.09"); rates are whole percents ("89%"); counts use thousands separators ("1,657").
- The newest period is "This week" (or "Today" at a daily interval), not its start date.

## Visual foundations

**Ground and surfaces.** The page is `bg-page`. Raised areas step up by a few points of lightness, never by shadow: `surface-strip` for the KPI strip, `surface-panel` for open filter panels, `bg-pill` for controls and the settings dialog, `surface-input` for dialog fields. Interaction states are their own surfaces: `surface-hover` for a hovered ranking row, `surface-selected` with `border-selected` for the chosen task-size bucket or an open filter toggle, `surface-pressed` with `text-active` for the pressed segment of a segmented control.

**Lines.** Every boundary is a 1px hairline. Use `border-hair` under the top navigation, `border-kpi` around and between KPI cards, `border-panel` between panels and ranking rows, `border-control` and `border-tabs` around controls, `border-input` around fields. No card has a colored edge.

**Text.** `text-primary` for headings and values, `text-body` for running copy, `text-control` for panel headings and field labels, `text-secondary` for captions, ranks and inactive tabs, `text-label` for KPI labels. `text-faint` is the chart-axis grey; it is under 4.5:1 on `bg-page`, so keep it to axis ticks and the subtitle, never to anything a reader must act on.

**Data color.** Color means a series, so each hue has one job:

- `series-trend` (blue) is cost per work unit and PR spend over time, its points and its end label; it also fills the PR-coverage strip.
- `series-merged` (blue) and `series-unmerged` (amber) split spend by merge outcome. `accent-amber` repeats the closed-unmerged total in text and marks known-subtotal "≥" labels.
- `series-work` (green) is work units delivered, drawn as a line on its own right-hand axis over spend.
- `size-1` … `size-7` stack delivered work by task-size bucket, small to large, in that order.
- Models and model combinations get a stable hue from their name (hsl at 72% saturation, 66% lightness, hue hashed from the key), so a model keeps its color across views. Do not assign model colors by hand.
- `accent-purple` belongs to the brand: the lit bar of the mark and the active-tab underline. Don't use it for a data series.

**Type.** Everything is set in JetBrains Mono, including SVG chart text. Use `kpi-value` (28px bold) for headline numbers, `page-title` for the page heading, `bucket-heading` for the selected size bucket, `section-label` in capitals with 1.3px tracking for panel headings, `kpi-label` in capitals with 1px tracking for card labels, `body` for table text, `control` for buttons and tabs, and `caption` or `micro` for notes. Chrome sizes (`brand-name`, `nav-link`, `brand-sub`) are in rem because the root size scales with the viewport between 13px and 22px.

**Spacing and layout.** The page is at most `page-max` wide with `space-26` top and `space-28` side padding. Panels stack vertically with `space-22` above and below and a `border-panel` rule between them. The KPI strip is five equal columns (two below 900px); the task-size picker is seven (four below 1000px, three below 600px). Charts are authored on a `chart-viewbox` 1240-unit canvas and scale to their container, with `timeline-min` and `comparison-min` floors below which they scroll sideways.

**Radii.** Small and square-ish: `radius-2` for bar tracks and legend swatches, `radius-3` for pressed segments and small buttons, `radius-4` for fields and picker buttons, `radius-5` for segmented-control frames, panels and tooltips, `radius-9` for the settings dialog. Legend dots use `radius-dot`.

**Elevation.** Only two things float: chart tooltips (`surface-tooltip`, `border-tooltip`, `shadow-tooltip`) and the settings dialog (`shadow-dialog` over a `scrim` with a 3px blur).

**States.** Keyboard focus is a solid 2px `focus-ring` outline (9.9:1 on `bg-page`), offset 3px outside comparison buttons and timeline bars and 3px inside the cost-by-size bucket bands; inside the dialog it is `accent-violet` offset 2px. Disabled controls drop to `disabled` opacity. A ranked cost bar is filled at `cost-fill`; candidates below the thresholds fall to `cost-fill-unqualified` and `text-unqualified`. Bars that show known spend only carry a `hatch` pattern at `hatch-stroke` opacity.

**Motion.** None. The page refreshes in place every minute; nothing animates.

## Iconography

The mark is four rounded bars on a shared baseline with the tallest one lit: a spend chart with its outlier. Its geometry is fixed (a 24-unit grid, bars 4 wide with `radius-mark-bar` corners). The three short bars are `bb-bar`; the peak bar carries burn state: `bb-peak` nominal, `bb-pass` improving, `bb-warn` elevated, `bb-fail` over budget. With no data all four bars are `bb-bar-idle`. In the top navigation the mark sits at 22px beside the wordmark. On an app tile it sits on `bb-tile` with `radius-tile` corners. The light theme exists only for the mark (favicons on light browser chrome); the dashboard itself is dark-only.

Interface icons are a handful of 1.5px-stroke line glyphs drawn inline with `currentColor`: a gear for Settings and two sliders for Filters, at 14–15px beside a label. There is no icon font and no emoji. Chart glyphs are typographic: "?" for an empty period, "≥" for a partial total, "×" for an unsuccessful PR, "◇" for an unknown outcome, "●" median and "○" P90.

## Charts

- Draw lines and bars in SVG with labels in the same mono face. Gridlines are `chart-grid` (trend) or `chart-grid-strong` (cost by size); axis text is `text-faint` or `text-secondary`.
- An unmeasured period breaks a line; it never dips to zero. A bar with no comparable PRs is replaced by "?".
- A second measure gets its own right-hand axis in its own series color, labelled "(right axis)" in the legend.
- Put the direction cue ("↓ lower is better") and the meaning of special marks in one caption line above the plot.
- Hover and keyboard focus reveal the same detail; every bar and point is focusable and has a text label.
- Rankings show every qualifying candidate, then a collapsed "N more" list for the rest. Never hide a model because its price is missing; show it with "Price needed" and "—".

## Using this system

Components here are static renditions of the dashboard's React components, styled by `components/bundle.css` (the dashboard's own stylesheet with its colors pointed at these tokens). Load the tokens, then `bundle.css`, and use the same class names. Each component's guideline names the source component and what it needs.

`components/bundle.js` adds two plain helpers on `window.Blackbox`: `ledgerIcon({ size, burn, title })` returns the mark's SVG markup for a burn state, and `candidateColor(key)` returns a model's chart color from its key, exactly as the dashboard derives it.
