# Handoff: Blackbox — Efficiency Dashboard

## Overview
`blackbox flight recorder` is an internal observability dashboard that reports LLM
token usage and cost across a fleet of agents/pipelines, and — its differentiator —
ties spend to delivered **story points (SP)**. The single **Efficiency** page answers:
"what does a story point cost, broken down by tag/workflow, source, and model, and
which models are actually healthy?" It combines KPI cards, breakdown tables, several
data-viz charts, a model×complexity success matrix, and a set of internal
model-health signals.

## About the Design Files
The file in this bundle (`Blackbox Efficiency.dc.html`) is a **design reference
created in HTML** — a prototype showing intended look and behavior, **not production
code to copy directly**. The charts are rendered with hand-built inline SVG driven by
mock data arrays in the component logic; treat them as a spec for what to build, not a
charting implementation to lift.

Your task is to **recreate this design in the target codebase's existing environment**
(React/Vue/Svelte/etc.) using its established patterns and a real charting layer
(Recharts, visx, ECharts, D3, or equivalent). Wire the visuals to real telemetry
rather than the mock arrays. If no frontend environment exists yet, pick the most
appropriate framework and implement there.

## Fidelity
**High-fidelity.** Final colors, typography, spacing, and layout are all intentional
and specified below. Recreate pixel-faithfully, but swap the bespoke SVG charts for
the codebase's charting library while preserving the exact color mapping, thresholds,
axis treatment, and labels described here.

## Global Design Language
- **Aesthetic:** dark "flight recorder" terminal. Near-black backgrounds, hairline
  borders, monospace type throughout, small all-caps letter-spaced section headers.
  Minimal chrome; data is the hero. No gradients, no rounded cards beyond 2–3px, no
  emoji.
- **Font:** `"JetBrains Mono", ui-monospace, monospace` (Google Fonts, weights 400/500/700).
  Applied to the whole document, including SVG text.
- **Page background:** `#0a0a0b`.
- **Section rhythm:** each content block is a `<section>` with `padding: 22px 26px`
  and a `border-bottom: 1px solid #141417`.
- **Section header:** `font-size:11px; letter-spacing:.14em; text-transform:uppercase;
  color:#6e6e76; margin-bottom:~14–18px`.
- **Chart card wrapper:** `border:1px solid #1e1e22; background:#0c0c0e;
  padding:16px 18px 14px`. Card sub-label: `font-size:10px; letter-spacing:.1em;
  uppercase; color:#66666e`.
- **Charts are full-width, responsive:** authored on a `viewBox="0 0 1240 H"` SVG with
  `style="width:100%; height:auto; display:block"`.

## Design Tokens

### Colors
| Token | Hex / value | Use |
|---|---|---|
| Page bg | `#0a0a0b` | body |
| Section bg (filter bar) | `#0c0c0e` | filter row, chart cards |
| KPI card bg | `#0e0e10` | KPI cards |
| Chart card bg | `#0c0c0e` | chart containers |
| Border strong | `#26262b` | KPI card borders |
| Border med | `#1e1e22` | chart card borders |
| Border hairline | `#1b1b1f` / `#141417` | nav, section dividers |
| Row divider | `#131316` | table row borders |
| Grid line | `#17171b` | chart gridlines |
| Track (empty bar) | `#131317` | bar chart track |
| Text primary | `#ededf0` | KPI values, emphasis |
| Text body | `#d7d7db` / `#c9c9d0` | table cells, labels |
| Text muted | `#8a8a92` | secondary copy |
| Text dim | `#66666e` / `#6e6e76` | labels, headers |
| Text faint | `#5c5c64` / `#4a4a52` | captions, low-sample |
| Accent purple | `#8b5cf6` | primary series, active nav, Claude/Billable |
| Accent blue | `#3b82f6` | secondary series ($/SP, CI pass), highlighted KPI left-border |
| Accent green | `#34d399` | cached, success, cache-hit, positive |
| Accent orange | `#f59e0b` | Codex, $/SP bars, amber warning band |
| Accent red | `#f87171` | failure / critical band |
| Terminal green chip | text `#34d399`, border `#1f5f36`, bg `#071108` | source coverage chips |
| Warning banner | text `#d9c98a`, border `#3a3618`, bg `#161507` | "not yet tune-ready" |

Heatmap/scatter fills are the accent colors at variable alpha (see per-chart notes).

### Typography scale
- Section header: 11px / 700-ish weight visual via letter-spacing, uppercase, `.14em`.
- Card sub-label: 10px uppercase, `.1em`.
- KPI label: 10px uppercase, `.1em`, `#66666e`.
- KPI value: 22px / 700, `#ededf0`.
- Table header: 10px uppercase, `.1em`, `#5c5c64`, weight 400.
- Table cell: 13px, first column `#ededf0`, numerics right-aligned `#d7d7db`.
- Body copy: 11–12px, line-height ~1.55–1.65.
- Chart labels: 10.5–15px depending on role (see charts).

### Spacing / radius
- Section padding `22px 26px`; card padding `16px 18px 14px`.
- Grid gaps: KPI row `12px`; chart pair grids `16px`.
- Border radius: cards square (1px borders); heatmap cells `rx:2`.

## Screens / Views

### Screen: Efficiency (single page)
Vertical stack of sections. Top to bottom:

**1. Nav bar** — `display:flex; justify-content:space-between; padding:11px 20px;
border-bottom:1px solid #1b1b1f`.
- Left: `blackbox` (700, `#f2f2f4`) + `flight recorder` (11px, `#5c5c64`), baseline-aligned, gap 8px.
- Right: single tab `Efficiency`, `#ededf0` with a `1px solid #8b5cf6` bottom border
  (active indicator). **Ledger and Vitals tabs were removed** — Efficiency is the only page.

**2. Filter bar** — right-aligned, `padding:9px 20px; border-bottom:1px solid #141417;
bg:#0c0c0e`. Two pseudo-dropdowns: `Window: [30 days ▾]` and `Tag: [All tags ▾]`,
each a `border:1px solid #26262b; bg:#111114; padding:4px 10px; radius:3px` pill with a
`#5c5c64` label to its left. (Currently static; wire to real filters — they should drive
every window/tag-scoped query on the page.)

**3. FLEET EFFICIENCY — TOKENS PER STORY POINT (30 DAYS)**
- KPI card grid: `grid-template-columns:repeat(auto-fit, minmax(150px, 1fr)); gap:12px`.
  8 cards: TOKENS/SP `19.0M`, $/SP `$10.30`, SP/DAY `22.90`, SPEND/DAY `$235.95`,
  SP DELIVERED `687.00`, FLEET TOKENS `13055.82M`, FLEET SPEND `$7078.41`,
  CACHE HIT RATIO `99%`. Cards for **$/SP, SPEND/DAY, FLEET TOKENS, FLEET SPEND** carry
  a `border-left:2px solid #3b82f6` accent; the rest are plain `1px solid #26262b`.
- Caption (11px `#5c5c64`): waste-inclusive fleet lens note.
- **Hero chart — "Efficiency Trend":** dual-axis line chart over 30 days.
  - Purple line + subtle purple area fill (`rgba(139,92,246,0.13)`) = **Tokens/SP**, left axis (`…M`).
  - Blue line (`#3b82f6`) = **$/SP**, right axis (`$…`).
  - 4 horizontal gridlines; left labels tokens, right labels dollars; ~6 x-axis date
    labels; end-of-series dots on both lines. Legend row above the chart.

**4. PER TAG (30 DAYS)** — table then a 2-chart grid.
- Table columns: Tag | Tokens | Cost | **SP** | Cache Hit. Cache-hit values colored
  `#34d399` (0% → `#66666e`). Rows: interactive `8739.7M / $4495.13 / 402 / 99%`,
  skeleton-crew `1866.94M / $1297.29 / 118 / 96%`, oversight `2449.19M / $1285.98 / 205 / 100%`,
  litellm `7 / $0.00 / 0 / 0%`.
- Caption: tags are multi-valued (column sum can exceed fleet total).
- Chart grid `repeat(auto-fit, minmax(420px,1fr))`: **Cost by Tag** (purple hbars,
  `$` values) and **Story Points Delivered by Tag** (blue `#3b82f6` hbars, `… SP`).

**5. PER SOURCE (30 DAYS)** — table + one chart.
- Columns: Source | Tokens | Cost | SP | Cache Hit. Rows: claude `8273.48M / $4282.71 / 402 / 100%`,
  codex `2915.4M / $1498.40 / 167 / 97%`, skeleton-crew `1866.94M / $1297.29 / 118 / 96%`,
  litellm `7 / $0.00 / 0 / 0%`.
- **Cache Hit Ratio by Source** — green hbars, domain fixed 0–100, `%` values.

**6. PER MODEL (30 DAYS)** — table + 2-chart grid.
- Columns: Model | Tokens | Cost | SP | Cache Hit. 11 rows (claude-opus-4-8 … gemini-2.5-flash);
  see the HTML for exact values.
- Chart grid: **Cost by Model** (purple hbars, `$x.xx`) and **$ per Story Point by Model**
  (orange `#f59e0b` hbars, `$x.xx / SP`, with a one-line explainer). This $/SP-by-model
  view is the extrapolator lens — cheaper-per-SP models pull the fleet average down.

**7. MODEL × COMPLEXITY SUCCESS RATE** — heatmap.
- Amber warning banner ("Not yet tune-ready. Cells below n=5 are greyed…").
- Explainer copy + a "POST-FIX · since …" sub-header + a color legend
  (≥75% green / 55–74% amber / <55% red / n<5 greyed).
- Grid: rows = model × effort (e.g. `claude-sonnet-4-6 · high`), columns = complexity
  buckets keyed to story points: **XS=1, S=2, M=3–4, L=5–8, XL=13+**. Each cell shows a
  success **rate %** (15px/700) and **n=sample** (10.5px) below it. Color by rate:
  ≥75 green `rgba(52,211,153, 0.16–0.68)`, 55–74 amber `rgba(245,158,11,…)`,
  <55 red `rgba(248,113,113,…)`; **n<5 → bg `#111114`, text `#4a4a52`, `1px #1c1c20`
  outline** (greyed). Null rate renders `—`. Cell `rx:2`, 5px gap.
  - Worked example the design must support: "sonnet · high" row × "M" column = 90% (n=47).

**8. MODEL HEALTH SIGNALS** — intro copy + 4-chart grid + coverage matrix.
  Framing rules stated in copy: read each model against its own trailing baseline
  (drift, not fixed cross-model bars); condition on requested effort; state which
  signal each rating rests on per source.
  - **1 · Reasoning Token Share × Effort** (Codex; tag "unfakeable"): numeric heatmap,
    rows = codex models, cols = effort `low/med/high/xhigh`, cell = reasoning share %.
    Color ramp: ≥45 green, 25–44 amber, <25 red. Healthy rows climb left→right;
    `gpt-5.6-terra` stays flat near-zero = refusal. Copy notes Claude can't appear
    (thinking folds into output tokens).
  - **2 · Thinking Depth vs Turn Ratio** (Claude; "ground truth"): scatter,
    x = thinking-turn ratio 60–100%, y = chars/thinking-turn 0–3200. Green zone fill
    above 2000, red zone fill below 600, dashed threshold lines + left-anchored labels
    "healthy ≥ 2000" / "critical < 600". Points colored green/amber/red by depth.
    Point labels anchor left normally but **flip to right-anchored in the right ~15% of
    the x-range** so they don't clip. Highlight case: `fable-5` at ratio 96.4%, depth
    538 (high ratio, critical depth).
  - **3 · Edits Without Prior Read** (both harnesses): hbars 0–40%, per-value color
    (<10 green / 10–25 amber / >25 red), dashed vertical band markers at **6% ("healthy")**
    and **34% ("guessing")**. `claude-fable-5` highlighted mid-band at 12.3% (bold value).
  - **4 · Outcome Anchors** ("calibration target"): grouped hbars per model — review
    pass % (green) and CI pass % (blue) as two stacked sub-bars, with `review x% /
    CI y% · rework z` labels to the right.
  - **Signal Coverage by Source** (full-width): matrix, rows = claude/codex/litellm,
    cols = Reasoning share / Thinking depth / Edits w/o read / Outcome anchors. Cells:
    ✓ green (available), ✗ grey with reason ("folded into output", "encrypted",
    "unavailable"), ~ amber for partial. Communicates which signal each source can report.

**9. SOURCE COVERAGE** — row of terminal-green chips
  (`claude · 3156 · 2026-07-22 19:45 UTC`, etc.) + a caption
  ("84744 usage events · 342 work units…").

## Interactions & Behavior
- **Nav:** single active tab (Efficiency). Non-active tab hover would lighten to
  `#c9c9d0` (only relevant if tabs return).
- **Filters (to build):** Window and Tag dropdowns should re-scope all windowed
  queries and re-render every section. Currently static placeholders.
- **Charts:** static in the prototype. In production add hover tooltips (value + n,
  date, model) per the charting library. Preserve the exact color→meaning mapping and
  thresholds — they are semantic, not decorative.
- **Responsive:** KPI and chart grids use `auto-fit minmax()` and reflow; charts scale
  via SVG `viewBox` + `width:100%`. Tables are full-width.
- **Chart legibility (important):** because charts are SVG scaled to their container,
  the health-signal charts must stay wide enough to read. Their grid is
  `repeat(auto-fit, minmax(900px, 1fr))` — at most 2-up, and 1-up below ~1800px — so
  each chart renders close to its native ~1240px viewBox width. The tag/model chart
  pairs use `minmax(420px, 1fr)`. When reimplementing with a real charting library,
  set a comparable min-width / max 2-column rule; don't let these charts drop below
  ~600px wide or the labels become illegible. In-chart font sizes were raised for the
  same reason (heatmap cells 17px, labels 15px, axis/point labels 13–14px within the
  1240 viewBox).
- No loading/error/empty states are designed yet except the matrix's "not yet
  tune-ready" banner and the greyed low-sample cells — carry both concepts through.

## State Management
Data the page needs (all currently mock arrays in the component — replace with fetches):
- `window` (e.g. 30 days) and `tag` filter selections → drive all queries.
- Fleet KPIs (tokens/SP, $/SP, SP/day, spend/day, SP delivered, fleet tokens/spend, cache-hit ratio).
- Time series: 30-day tokens/SP and $/SP (hero); 14-day billable vs cached (if the
  stacked view is retained — present in logic, see note).
- Breakdowns: per-tag, per-source, per-model rows (tokens, cost, SP, cache-hit).
- Success matrix: `cols` (`{key, sp}`) + `rows` (`{label, cells:[[rate,n],…]}`).
- Health signals: `reasoningRows`/`reasoningCols`, `thinkingPoints`
  (`{label, ratio, depth}`), `editsRows` (`{label, v}`), `outcomeRows`
  (`{label, review, ci, rework}`), and the coverage matrix.

## Chart implementation notes (for the "generic" goal the user asked about)
The prototype's charts are pure functions of small data shapes; keep that contract when
you reimplement:
- **Heatmaps** (complexity, reasoning, coverage): `cols[]` + `rows[{label, cells[]}]`,
  plus a `colorFn(value) → {bg, fg, low}`. Swappable color functions handle the
  different thresholds (success-rate vs share vs availability).
- **Horizontal bars** (cost/SP/cache/edits): `items[{label, value}]`, a color, a value
  formatter, and an optional fixed `max` (100 for %, 40 for edits) + band markers.
- **Scatter** (thinking): `points[{label, x, y}]` + threshold bands.
This keeps the matrix and every signal chart data-driven, so wiring real telemetry is
just supplying the arrays.

## Assets
None. No images or icon fonts — all visuals are type + SVG primitives (rects, lines,
polylines, circles, text). Add only the JetBrains Mono web font.

## Files
- `Blackbox Efficiency.dc.html` — the complete design reference (template markup +
  logic class with all chart renderers and mock data). This is a "Design Component"
  HTML file; open it in a browser to view. All copy, KPI values, table rows, and chart
  data live inside it and are the source of truth for exact values.
