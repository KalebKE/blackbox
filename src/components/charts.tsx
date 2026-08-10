import type { JSX } from "react";
import { fmtCount, fmtDay } from "@/lib/format";
import type { DailyRow } from "@/lib/metrics";
import type { CoverageEntry, ReasoningByEffort, ThinkingPoint } from "@/lib/discipline";
import { REWORK_WINDOW_DAYS } from "@/lib/completion";

/**
 * Server-rendered SVG charts, ported 1:1 from the design reference
 * (docs/design/efficiency-reference.dc.html — its renderers are React
 * createElement code, so geometry, colors, and thresholds carry over
 * exactly). All charts are pure functions of small data shapes; every color
 * mapping is semantic, not decorative.
 */

const svgStyle = { width: "100%", height: "auto", display: "block" } as const;

// -------------------------------------------------------------------
// Hero: dual-axis tokens/SP + $/SP lines
// -------------------------------------------------------------------

/**
 * Round up to a readable axis top: 1, 2, 2.5 or 5 × a power of ten. Keeps the
 * four gridline steps at values a reader can label exactly, which fixed-width
 * quantization (`ceil(max/200)*200`) cannot — that forced a 201M day onto a
 * 400M axis and squashed every bar to half height.
 */
export function niceCeil(v: number): number {
  if (!Number.isFinite(v) || v <= 0) return 1;
  const mag = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) {
    if (v <= m * mag) return m * mag;
  }
  return 10 * mag;
}

/** Label a gridline with just enough decimals to distinguish it from the next. */
export function axisLabel(v: number, step: number): string {
  const dp = step >= 10 ? 0 : step >= 1 ? 1 : step >= 0.1 ? 2 : 3;
  return v.toFixed(dp);
}

// -------------------------------------------------------------------
// Stacked billable vs cached daily bars
// -------------------------------------------------------------------

export function StackedChart({ rows }: { rows: DailyRow[] }): JSX.Element {
  const w = 1240;
  const h = 300;
  const padL = 62;
  const padR = 14;
  const padT = 16;
  const padB = 28;
  const pw = w - padL - padR;
  const ph = h - padT - padB;
  const n = rows.length;
  const totalsM = rows.map((r) => (r.billable + r.cached) / 1e6);
  const maxT = niceCeil(Math.max(...totalsM, 1));
  const sy = (v: number) => padT + ph * (1 - v / maxT);
  const band = pw / Math.max(n, 1);
  const bw = band * 0.62;

  const grid = [];
  const steps = 4;
  for (let g = 0; g <= steps; g++) {
    const y = padT + (ph * g) / steps;
    const gv = maxT - (maxT * g) / steps;
    grid.push(
      <line key={`g${g}`} x1={padL} x2={w - padR} y1={y} y2={y} stroke="#17171b" strokeWidth={1} />,
      <text key={`t${g}`} x={padL - 10} y={y + 4} textAnchor="end" fontSize={12} fill="#5c5c64">
        {axisLabel(gv, maxT / steps)}M
      </text>,
    );
  }

  return (
    <svg viewBox={`0 0 ${w} ${h}`} style={svgStyle}>
      {grid}
      {rows.map((r, i) => {
        const x = padL + band * i + (band - bw) / 2;
        // A nonzero day never renders as nothing: sub-pixel bars vanished
        // silently, reading as "no work" rather than "a little work".
        const minH = (v: number, px: number) => (v > 0 ? Math.max(px, 1) : 0);
        const bh = minH(r.billable, (ph * (r.billable / 1e6)) / maxT);
        const ch = minH(r.cached, (ph * (r.cached / 1e6)) / maxT);
        const byTop = padT + ph - bh;
        const cyTop = byTop - ch;
        return (
          <g key={i}>
            <rect x={x} y={byTop} width={bw} height={bh} fill="#8b5cf6" />
            <rect x={x} y={cyTop} width={bw} height={ch} fill="#34d399" />
            <text x={x + bw / 2} y={h - 8} textAnchor="middle" fontSize={11} fill="#5c5c64">
              {fmtDay(r.date)}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

// -------------------------------------------------------------------
// Horizontal bars (cost/SP/cache/edits share this)
// -------------------------------------------------------------------

export interface HBarItem {
  label: string;
  value: number;
}

export function HBars({
  items,
  color,
  fmt,
  max,
}: {
  items: HBarItem[];
  color: string;
  fmt: (v: number) => string;
  max?: number;
}): JSX.Element {
  const w = 1240;
  const rowH = 40;
  const padT = 4;
  const labelW = 230;
  const valW = 130;
  const h = padT * 2 + Math.max(items.length, 1) * rowH;
  const x0 = labelW;
  const x1 = w - valW;
  const bw = x1 - x0;
  const mx = max ?? Math.max(...items.map((d) => d.value), 1e-9);

  if (items.length === 0) {
    return (
      <svg viewBox={`0 0 ${w} ${h}`} style={svgStyle}>
        <text x={0} y={padT + rowH / 2} fontSize={12} fill="#5c5c64">
          no data in window
        </text>
      </svg>
    );
  }

  return (
    <svg viewBox={`0 0 ${w} ${h}`} style={svgStyle}>
      {items.map((d, i) => {
        const cy = padT + i * rowH + rowH / 2;
        const bl = bw * (d.value / mx);
        return (
          <g key={i}>
            <text x={0} y={cy + 4} fontSize={13} fill="#c9c9d0">
              {d.label}
            </text>
            <rect x={x0} y={cy - 9} width={bw} height={18} fill="#131317" />
            <rect
              x={x0}
              y={cy - 9}
              width={Math.max(bl, 1.5)}
              height={18}
              fill={d.value ? color : "#2a2a30"}
            />
            <text x={w} y={cy + 4} textAnchor="end" fontSize={13} fill="#ededf0">
              {fmt(d.value)}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

// -------------------------------------------------------------------
// Model × complexity success heatmap
// -------------------------------------------------------------------

function successCellStyle(rate: number | null, n: number): { bg: string; fg: string; low: boolean } {
  if (n < 5 || rate === null) return { bg: "#111114", fg: "#4a4a52", low: true };
  const pct = rate * 100;
  if (pct >= 75) {
    const t = (pct - 75) / 25;
    return { bg: `rgba(52,211,153,${0.16 + 0.52 * t})`, fg: "#daf7ea", low: false };
  }
  if (pct >= 55) {
    const t = (pct - 55) / 20;
    return { bg: `rgba(245,158,11,${0.14 + 0.34 * t})`, fg: "#f6ddb0", low: false };
  }
  const t = (55 - pct) / 55;
  return { bg: `rgba(248,113,113,${0.14 + 0.34 * t})`, fg: "#f4bcbc", low: false };
}

export interface RateHeatmapCol {
  key: string;
  sub: string;
}

export interface RateHeatmapRow {
  model: string;
  cells: Record<string, { rate: number; n: number; reliable: boolean }>;
}

/** Generic model × bucket rate heatmap (rework-free rate, etc.). */
export function RateHeatmap({
  cols,
  rows,
  emptyNote,
}: {
  cols: RateHeatmapCol[];
  rows: RateHeatmapRow[];
  emptyNote: string;
}): JSX.Element {
  const w = 1240;
  const labelW = 236;
  const headerH = 46;
  const rowH = 54;
  const gap = 5;
  const colW = (w - labelW) / cols.length;
  const h = headerH + Math.max(rows.length, 1) * rowH;

  return (
    <svg viewBox={`0 0 ${w} ${h}`} style={svgStyle}>
      {cols.map((c, ci) => {
        const cx = labelW + ci * colW + colW / 2;
        return (
          <g key={ci}>
            <text x={cx} y={22} textAnchor="middle" fontSize={16} fontWeight={700} fill="#c9c9d0">
              {c.key}
            </text>
            {c.sub && (
              <text x={cx} y={38} textAnchor="middle" fontSize={12} fill="#5c5c64">
                {c.sub}
              </text>
            )}
          </g>
        );
      })}
      {rows.length === 0 && (
        <text x={0} y={headerH + 20} fontSize={13} fill="#5c5c64">
          {emptyNote}
        </text>
      )}
      {rows.map((r, ri) => {
        const y = headerH + ri * rowH;
        const cy = y + rowH / 2;
        return (
          <g key={ri}>
            <text x={0} y={cy + 4} fontSize={14} fill="#c9c9d0">
              {r.model}
            </text>
            {cols.map((c, ci) => {
              const cell = r.cells[c.key] ?? { rate: 0, n: 0, reliable: false };
              const st = successCellStyle(cell.n > 0 ? cell.rate : null, cell.n);
              const x = labelW + ci * colW + gap / 2;
              const label = cell.n === 0 ? "—" : `${Math.round(cell.rate * 100)}%`;
              return (
                <g key={ci}>
                  <rect
                    x={x}
                    y={y + gap / 2}
                    width={colW - gap}
                    height={rowH - gap}
                    fill={st.bg}
                    stroke={st.low ? "#1c1c20" : "none"}
                    strokeWidth={1}
                    rx={2}
                  />
                  <text
                    x={x + (colW - gap) / 2}
                    y={cy - 2}
                    textAnchor="middle"
                    fontSize={15}
                    fontWeight={700}
                    fill={st.fg}
                  >
                    {label}
                  </text>
                  <text
                    x={x + (colW - gap) / 2}
                    y={cy + 15}
                    textAnchor="middle"
                    fontSize={10.5}
                    fill={st.low ? "#4a4a52" : "rgba(255,255,255,0.45)"}
                  >
                    n={cell.n}
                  </text>
                </g>
              );
            })}
          </g>
        );
      })}
    </svg>
  );
}

// -------------------------------------------------------------------
// Reasoning share × effort heatmap (codex)
// -------------------------------------------------------------------

function reasoningColor(pct: number): { bg: string; fg: string } {
  if (pct >= 45) {
    const t = Math.min((pct - 45) / 45, 1);
    return { bg: `rgba(52,211,153,${0.16 + 0.5 * t})`, fg: "#daf7ea" };
  }
  if (pct >= 25) {
    const t = (pct - 25) / 20;
    return { bg: `rgba(245,158,11,${0.14 + 0.3 * t})`, fg: "#f6ddb0" };
  }
  const t = (25 - pct) / 25;
  return { bg: `rgba(248,113,113,${0.16 + 0.34 * t})`, fg: "#f4bcbc" };
}

export function ReasoningHeatmap({ data }: { data: ReasoningByEffort }): JSX.Element {
  const w = 1240;
  const labelW = 210;
  const headerH = 34;
  const rowH = 44;
  const gap = 5;
  const colW = (w - labelW) / Math.max(data.cols.length, 1);
  const h = headerH + Math.max(data.rows.length, 1) * rowH;

  return (
    <svg viewBox={`0 0 ${w} ${h}`} style={svgStyle}>
      {data.cols.map((c, ci) => (
        <text
          key={ci}
          x={labelW + ci * colW + colW / 2}
          y={22}
          textAnchor="middle"
          fontSize={16}
          fontWeight={700}
          fill="#c9c9d0"
        >
          {c}
        </text>
      ))}
      {data.rows.length === 0 && (
        <text x={0} y={headerH + 20} fontSize={12} fill="#5c5c64">
          no codex usage in window
        </text>
      )}
      {data.rows.map((r, ri) => {
        const y = headerH + ri * rowH;
        const cy = y + rowH / 2;
        return (
          <g key={ri}>
            <text x={0} y={cy + 4} fontSize={15} fill="#c9c9d0">
              {r.model}
            </text>
            {r.cells.map((cell, ci) => {
              const x = labelW + ci * colW + gap / 2;
              const empty = cell.share == null;
              const pct = empty ? 0 : cell.share! * 100;
              const st = empty ? { bg: "#111114", fg: "#4a4a52" } : reasoningColor(pct);
              return (
                <g key={ci}>
                  <rect
                    x={x}
                    y={y + gap / 2}
                    width={colW - gap}
                    height={rowH - gap}
                    fill={st.bg}
                    rx={2}
                  />
                  <text
                    x={x + (colW - gap) / 2}
                    y={cy}
                    textAnchor="middle"
                    fontSize={17}
                    fontWeight={700}
                    fill={st.fg}
                  >
                    {empty ? "—" : `${pct.toFixed(0)}%`}
                  </text>
                  <text
                    x={x + (colW - gap) / 2}
                    y={cy + 15}
                    textAnchor="middle"
                    fontSize={11}
                    fill={empty ? "#4a4a52" : "rgba(255,255,255,0.45)"}
                  >
                    n={cell.n}
                  </text>
                </g>
              );
            })}
          </g>
        );
      })}
    </svg>
  );
}

// -------------------------------------------------------------------
// Thinking depth vs turn ratio scatter (claude)
// -------------------------------------------------------------------

export function ThinkingScatter({ points }: { points: ThinkingPoint[] }): JSX.Element {
  const measurable = points.filter((p) => !p.redacted);
  const estimated = points.filter((p) => p.redacted && p.depth_est !== null);
  const w = 1240;
  const h = 420;
  const padL = 74;
  const padR = 24;
  const padT = 18;
  const padB = 46;
  const pw = w - padL - padR;
  const ph = h - padT - padB;
  const xMin = 0;
  const xMax = 100;
  const yMax = 3200;
  const sx = (v: number) => padL + (pw * (v - xMin)) / (xMax - xMin);
  const sy = (v: number) => padT + ph * (1 - v / yMax);

  return (
    <svg viewBox={`0 0 ${w} ${h}`} style={svgStyle}>
      <rect x={padL} y={sy(600)} width={pw} height={padT + ph - sy(600)} fill="rgba(248,113,113,0.06)" />
      <rect x={padL} y={padT} width={pw} height={sy(2000) - padT} fill="rgba(52,211,153,0.06)" />
      {[0, 600, 1000, 2000, 3000].map((gy, i) => (
        <g key={i}>
          <line x1={padL} x2={w - padR} y1={sy(gy)} y2={sy(gy)} stroke="#17171b" />
          <text x={padL - 10} y={sy(gy) + 4} textAnchor="end" fontSize={13} fill="#5c5c64">
            {gy}
          </text>
        </g>
      ))}
      <line x1={padL} x2={w - padR} y1={sy(2000)} y2={sy(2000)} stroke="#34d399" strokeDasharray="3 3" opacity={0.5} />
      <line x1={padL} x2={w - padR} y1={sy(600)} y2={sy(600)} stroke="#f87171" strokeDasharray="3 3" opacity={0.5} />
      <text x={padL + 6} y={sy(2000) - 6} fontSize={13} fill="#34d399">
        healthy ≥ 2000
      </text>
      <text x={padL + 6} y={sy(600) + 14} fontSize={13} fill="#f4bcbc">
        critical &lt; 600
      </text>
      {[0, 25, 50, 75, 100].map((gx, i) => (
        <text key={i} x={sx(gx)} y={h - 16} textAnchor="middle" fontSize={13} fill="#5c5c64">
          {gx}%
        </text>
      ))}
      <text x={padL + pw / 2} y={h - 2} textAnchor="middle" fontSize={13} fill="#66666e">
        THINKING-TURN RATIO
      </text>
      <text
        x={18}
        y={padT + ph / 2}
        textAnchor="middle"
        fontSize={13}
        fill="#66666e"
        transform={`rotate(-90 18 ${padT + ph / 2})`}
      >
        CHARS / THINKING TURN
      </text>
      {measurable.length === 0 && estimated.length === 0 && (
        <text x={padL + pw / 2} y={padT + ph / 2} textAnchor="middle" fontSize={12} fill="#5c5c64">
          no thinking data in window
        </text>
      )}
      {measurable.map((p, i) => {
        const ratioPct = p.ratio * 100;
        const x = sx(ratioPct);
        const y = sy(Math.min(p.depth, yMax));
        const col = p.depth >= 2000 ? "#34d399" : p.depth < 600 ? "#f87171" : "#f59e0b";
        const flip = ratioPct > xMax - (xMax - xMin) * 0.15;
        return (
          <g key={i}>
            <circle cx={x} cy={y} r={5} fill={col} stroke="#0c0c0e" strokeWidth={1.5} />
            <text
              x={x + (flip ? -9 : 9)}
              y={y + 4}
              textAnchor={flip ? "end" : "start"}
              fontSize={14}
              fill="#c9c9d0"
            >
              {p.model.replace(/^claude-/, "")}
            </text>
          </g>
        );
      })}
      {estimated.map((p, i) => {
        const ratioPct = p.ratio * 100;
        const x = sx(ratioPct);
        const y = sy(Math.min(p.depth_est!, yMax));
        const col = p.depth_est! >= 2000 ? "#34d399" : p.depth_est! < 600 ? "#f87171" : "#f59e0b";
        const flip = ratioPct > xMax - (xMax - xMin) * 0.15;
        return (
          <g key={`e${i}`}>
            <circle
              cx={x}
              cy={y}
              r={5}
              fill="none"
              stroke={col}
              strokeWidth={2}
              strokeDasharray="2 2"
            />
            <text
              x={x + (flip ? -9 : 9)}
              y={y + 4}
              textAnchor={flip ? "end" : "start"}
              fontSize={14}
              fill="#8a8a92"
            >
              {p.model.replace(/^claude-/, "")} (est)
            </text>
          </g>
        );
      })}
    </svg>
  );
}

// -------------------------------------------------------------------
// Unified reasoning-intensity bars (solid = measured, hollow = estimated)
// -------------------------------------------------------------------
// Edits without prior read hbars with band markers
// -------------------------------------------------------------------

export function EditsChart({
  rows,
}: {
  rows: { label: string; v: number; n: number }[];
}): JSX.Element {
  const w = 1240;
  const labelW = 210;
  // Room for the percentage AND its sample size: a 12.5% from n=8 rendered
  // identically to one from n=4,693 when only the percentage was drawn.
  const valW = 150;
  const padT = 8;
  const rowH = 42;
  const x0 = labelW;
  const x1 = w - valW;
  const bw = x1 - x0;
  const mx = Math.max(40, ...rows.map((r) => Math.ceil(r.v / 10) * 10));
  const h = padT * 2 + Math.max(rows.length, 1) * rowH + 22;
  const sxv = (v: number) => x0 + bw * (v / mx);

  return (
    <svg viewBox={`0 0 ${w} ${h}`} style={svgStyle}>
      {[
        { v: 6, c: "#34d399", t: "6% healthy" },
        { v: 34, c: "#f87171", t: "34% guessing" },
      ].map((b, i) => (
        <g key={i}>
          <line
            x1={sxv(b.v)}
            x2={sxv(b.v)}
            y1={padT}
            y2={padT + rows.length * rowH}
            stroke={b.c}
            strokeDasharray="3 3"
            strokeWidth={1}
            opacity={0.6}
          />
          <text x={sxv(b.v)} y={padT + rows.length * rowH + 15} textAnchor="middle" fontSize={13} fill={b.c}>
            {b.t}
          </text>
        </g>
      ))}
      {rows.length === 0 && (
        <text x={0} y={padT + 20} fontSize={12} fill="#5c5c64">
          no sessions in window
        </text>
      )}
      {rows.map((r, i) => {
        const cy = padT + i * rowH + rowH / 2;
        const col = r.v < 10 ? "#34d399" : r.v <= 25 ? "#f59e0b" : "#f87171";
        return (
          <g key={i}>
            <text x={0} y={cy + 4} fontSize={15} fill="#c9c9d0">
              {r.label}
            </text>
            <rect x={x0} y={cy - 9} width={bw} height={18} fill="#131317" />
            <rect x={x0} y={cy - 9} width={Math.max(sxv(r.v) - x0, 1.5)} height={18} fill={col} />
            <text x={w} y={cy + 4} textAnchor="end" fontSize={15} fill="#c9c9d0">
              {r.v.toFixed(1)}%
              <tspan fontSize={12} fill="#8a8a92">
                {"  n=" + fmtCount(r.n)}
              </tspan>
            </text>
          </g>
        );
      })}
    </svg>
  );
}

// -------------------------------------------------------------------
// Outcome anchors: grouped review/CI bars
// -------------------------------------------------------------------

export function OutcomeChart({
  rows,
}: {
  rows: {
    label: string;
    review: number | null;
    ci: number | null;
    rework: number | null;
    n: number;
  }[];
}): JSX.Element {
  const w = 1240;
  const labelW = 210;
  const valW = 200;
  const padT = 10;
  const rowH = 56;
  const x0 = labelW;
  const x1 = w - valW;
  const bw = x1 - x0;
  const h = padT * 2 + Math.max(rows.length, 1) * rowH;
  const sxv = (v: number) => bw * (v / 100);

  return (
    <svg viewBox={`0 0 ${w} ${h}`} style={svgStyle}>
      {rows.length === 0 && (
        <text x={0} y={padT + 20} fontSize={12} fill="#5c5c64">
          no crew runs in window
        </text>
      )}
      {rows.map((r, i) => {
        const y = padT + i * rowH;
        const review = r.review == null ? 0 : Math.round(r.review * 100);
        const ci = r.ci == null ? 0 : Math.round(r.ci * 100);
        const rework = r.rework == null ? null : Math.round(r.rework * 100);
        return (
          <g key={i}>
            <text x={0} y={y + rowH / 2 + 4} fontSize={15} fill="#c9c9d0">
              {r.label}
            </text>
            <rect x={x0} y={y + 6} width={bw} height={14} fill="#131317" />
            {/* A null rate has no bar at all: drawing it as zero-length made
                "not measured" look identical to "failed everything". */}
            {r.review != null && (
              <rect x={x0} y={y + 6} width={sxv(review)} height={14} fill="#34d399" />
            )}
            <text x={x1 + 10} y={y + 17} fontSize={14} fill="#8a8a92">
              review {r.review == null ? "—" : `${review}%`}
            </text>
            <rect x={x0} y={y + 28} width={bw} height={14} fill="#131317" />
            {r.ci != null && (
              <rect x={x0} y={y + 28} width={sxv(ci)} height={14} fill="#3b82f6" />
            )}
            <text x={x1 + 10} y={y + 39} fontSize={14} fill="#8a8a92">
              CI {r.ci == null ? "—" : `${ci}%`} · rework{" "}
              {rework == null ? "—" : `${rework}%`} · n={fmtCount(r.n)}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

// -------------------------------------------------------------------
// Signal coverage matrix
// -------------------------------------------------------------------

const COVERAGE_COLS: { label: string; key: keyof CoverageEntry["signals"] }[] = [
  { label: "Reasoning share", key: "reasoning_share" },
  { label: "Thinking depth", key: "thinking_depth" },
  { label: "Edits w/o read", key: "edits_wo_read" },
  { label: "Outcome anchors", key: "outcomes" },
];

export function CoverageMatrixChart({ entries }: { entries: CoverageEntry[] }): JSX.Element {
  const w = 1240;
  const labelW = 120;
  const headerH = 40;
  const rowH = 58;
  const gap = 5;
  const colW = (w - labelW) / COVERAGE_COLS.length;
  const h = headerH + entries.length * rowH;

  return (
    <svg viewBox={`0 0 ${w} ${h}`} style={svgStyle}>
      {COVERAGE_COLS.map((c, ci) => (
        <text
          key={ci}
          x={labelW + ci * colW + colW / 2}
          y={24}
          textAnchor="middle"
          fontSize={11.5}
          fontWeight={700}
          fill="#c9c9d0"
        >
          {c.label}
        </text>
      ))}
      {entries.map((r, ri) => {
        const y = headerH + ri * rowH;
        const cy = y + rowH / 2;
        return (
          <g key={ri}>
            <text x={0} y={cy + 4} fontSize={13} fill="#c9c9d0">
              {r.source}
            </text>
            {COVERAGE_COLS.map((c, ci) => {
              const status = r.signals[c.key];
              const reason = r.reasons[c.key];
              const x = labelW + ci * colW + gap / 2;
              const yes = status === "yes";
              const part = status === "partial";
              const bg = yes ? "rgba(52,211,153,0.14)" : part ? "rgba(245,158,11,0.12)" : "#111114";
              const mark = yes ? "✓" : part ? "~" : "✗";
              const mc = yes ? "#34d399" : part ? "#f59e0b" : "#5c5c64";
              return (
                <g key={ci}>
                  <rect
                    x={x}
                    y={y + gap / 2}
                    width={colW - gap}
                    height={rowH - gap}
                    fill={bg}
                    stroke={yes || part ? "none" : "#1c1c20"}
                    rx={2}
                  />
                  <text
                    x={x + (colW - gap) / 2}
                    y={cy - 3}
                    textAnchor="middle"
                    fontSize={18}
                    fontWeight={700}
                    fill={mc}
                  >
                    {mark}
                  </text>
                  {reason && (
                    <text x={x + (colW - gap) / 2} y={cy + 16} textAnchor="middle" fontSize={10} fill="#5c5c64">
                      {reason}
                    </text>
                  )}
                </g>
              );
            })}
          </g>
        );
      })}
    </svg>
  );
}

// -------------------------------------------------------------------
const WEEK_MS = 7 * 86400 * 1000;

/**
 * Split weekly points into runs of adjacent weeks, so a missing week breaks
 * the line instead of being interpolated across. Weeks are pre-sorted and
 * exactly 7 days apart when contiguous; a day of slack absorbs any DST-ish
 * drift in the Date.parse round-trip.
 */
/**
 * Week-boundary tick dates spanning [minT, maxT], thinned so labels never
 * collide. The axis is time-linear, so evenly-spaced WEEKS land at uneven
 * pixel offsets only when the span is short; stepping by whole weeks keeps
 * every tick on a real bucket boundary rather than an arbitrary date.
 */
export function weekTicks(minT: number, maxT: number, pxPerMs: number, minPx = 64): string[] {
  // Snap to the Monday of minT's week, not to minT's own midnight: minT can
  // be a promotion event's raw datetime, which would offset EVERY label from
  // the week boundaries the points are actually plotted on.
  const d = new Date(minT);
  const midnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const first = midnight - ((new Date(midnight).getUTCDay() + 6) % 7) * 86400 * 1000;
  const step = Math.max(1, Math.ceil(minPx / Math.max(WEEK_MS * pxPerMs, 1e-9)));
  const out: string[] = [];
  for (let t = first, i = 0; t <= maxT; t += WEEK_MS, i += 1) {
    if (i % step === 0 && t >= midnight - WEEK_MS) out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

export function contiguousRuns<T extends { week: string }>(weeks: T[]): T[][] {
  const runs: T[][] = [];
  let run: T[] = [];
  let prev: number | null = null;
  for (const wk of weeks) {
    const t = Date.parse(wk.week + "T00:00:00Z");
    if (prev !== null && Math.abs(t - prev - WEEK_MS) > 86400 * 1000) {
      runs.push(run);
      run = [];
    }
    run.push(wk);
    prev = t;
  }
  if (run.length > 0) runs.push(run);
  return runs;
}

// Ratchet effect: per-repo edits-without-read trend with promotion markers
// -------------------------------------------------------------------

const TREND_PALETTE = ["#60a5fa", "#34d399", "#f59e0b", "#f87171", "#a78bfa", "#2dd4bf"];

/** Fleet-wide promotion markers, one per timestamp across all series. */
function dedupeEvents(
  trends: { events: { at: string; ref: string }[] }[],
): { at: string; ref: string }[] {
  const byAt = new Map<string, { at: string; ref: string }>();
  for (const t of trends) for (const e of t.events) if (!byAt.has(e.at)) byAt.set(e.at, e);
  return [...byAt.values()];
}

export function EditsTrendChart({
  trends,
}: {
  trends: {
    label: string;
    weeks: { week: string; pct: number; n: number }[];
    events: { at: string; ref: string }[];
  }[];
}): JSX.Element {
  const w = 1240;
  const h = 300;
  const padL = 44;
  const padR = 170;
  const padT = 12;
  // room for the dated tick row AND the caption beneath it
  const padB = 52;

  const times: number[] = [];
  for (const t of trends) {
    for (const wk of t.weeks) times.push(Date.parse(wk.week + "T00:00:00Z"));
    for (const e of t.events) times.push(Date.parse(e.at));
  }
  if (times.length === 0) {
    return (
      <svg viewBox={`0 0 ${w} 60`} style={svgStyle}>
        <text x={0} y={30} fontSize={12} fill="#5c5c64">
          no repo trend in window
        </text>
      </svg>
    );
  }
  const minT = Math.min(...times);
  const maxT = Math.max(...times);
  const span = Math.max(maxT - minT, 7 * 86400 * 1000);
  const maxPct = Math.max(
    50,
    Math.ceil(Math.max(...trends.flatMap((t) => t.weeks.map((wk) => wk.pct))) / 10) * 10,
  );
  const sx = (t: number) => padL + ((w - padL - padR) * (t - minT)) / span;
  const sy = (v: number) => padT + (h - padT - padB) * (1 - v / maxPct);

  // stagger right-edge labels so close endings stay readable
  const ends = trends
    .map((t, i) => ({ i, y: t.weeks.length ? sy(t.weeks[t.weeks.length - 1].pct) : sy(0) }))
    .sort((a, b) => a.y - b.y);
  const labelY = new Map<number, number>();
  let prev = -Infinity;
  for (const e of ends) {
    const y = Math.max(e.y, prev + 15);
    labelY.set(e.i, y);
    prev = y;
  }

  return (
    <svg viewBox={`0 0 ${w} ${h}`} style={svgStyle}>
      {[0, 25, 50, ...(maxPct > 50 ? [maxPct] : [])].map((g) => (
        <g key={g}>
          <line x1={padL} x2={w - padR} y1={sy(g)} y2={sy(g)} stroke="#1c1c22" strokeWidth={1} />
          <text x={padL - 8} y={sy(g) + 4} textAnchor="end" fontSize={12} fill="#5c5c64">
            {g}%
          </text>
        </g>
      ))}
      {/* Dated ticks: without them the gaps this chart now honestly leaves
          open are unreadable — you can see a break but not how wide it is. */}
      {weekTicks(minT, maxT, (w - padL - padR) / span).map((d) => {
        const x = sx(Date.parse(d + "T00:00:00Z"));
        return (
          <g key={d}>
            <line x1={x} x2={x} y1={h - padB} y2={h - padB + 4} stroke="#2a2a32" strokeWidth={1} />
            <text x={x} y={h - padB + 17} textAnchor="middle" fontSize={12} fill="#5c5c64">
              {fmtDay(d)}
            </text>
          </g>
        );
      })}
      {/* Promotion markers belong to the FLEET, not to any one series. Drawn
          inside the per-trend loop they stacked six identically-placed lines
          in six different colors, implying per-model attribution that does
          not exist. One neutral line per event. */}
      {dedupeEvents(trends).map((e) => (
        <line
          key={e.at}
          x1={sx(Date.parse(e.at))}
          x2={sx(Date.parse(e.at))}
          y1={padT}
          y2={h - padB}
          stroke="#6b7280"
          strokeDasharray="3 3"
          strokeWidth={1}
          opacity={0.7}
        />
      ))}
      {trends.map((t, i) => {
        const col = TREND_PALETTE[i % TREND_PALETTE.length];
        // Only draw a segment between CONSECUTIVE weeks. Spanning a gap draws
        // a confident straight line through weeks that were never measured —
        // two dots six weeks apart became a clean "steady rise". Broken runs
        // leave the gap visible; an isolated week stays a lone dot.
        const runs = contiguousRuns(t.weeks);
        return (
          <g key={t.label}>
            {runs.map((run, j) =>
              run.length > 1 ? (
                <polyline
                  key={`r${j}`}
                  points={run
                    .map(
                      (wk) =>
                        `${sx(Date.parse(wk.week + "T00:00:00Z")).toFixed(1)},${sy(wk.pct).toFixed(1)}`,
                    )
                    .join(" ")}
                  fill="none"
                  stroke={col}
                  strokeWidth={2}
                  strokeLinejoin="round"
                />
              ) : null,
            )}
            {t.weeks.map((wk, j) => (
              <circle
                key={j}
                cx={sx(Date.parse(wk.week + "T00:00:00Z"))}
                cy={sy(wk.pct)}
                r={3}
                fill={col}
              />
            ))}
            <text
              x={w - padR + 10}
              y={(labelY.get(i) ?? sy(0)) + 4}
              fontSize={14}
              fill={col}
            >
              {t.label}
            </text>
          </g>
        );
      })}
      <text x={padL} y={h - 6} fontSize={12} fill="#5c5c64">
        weekly buckets (week-start dates) · gap = no measured week · dashed = agent-rules promotion
      </text>
    </svg>
  );
}

// -------------------------------------------------------------------
// Daily cost split by MODE (how the work was driven)
// -------------------------------------------------------------------

const MODE_COLORS: Record<string, string> = {
  interactive: "#60a5fa",
  oversight: "#a78bfa",
  "skeleton-crew": "#f59e0b",
  push: "#34d399",
};

export function ModeSplitChart({
  rows,
  modes,
}: {
  rows: { date: string; costs: Record<string, number> }[];
  modes: readonly string[];
}): JSX.Element {
  const w = 1240;
  const h = 260;
  const padL = 62;
  const padR = 14;
  const padT = 16;
  const padB = 28;
  const pw = w - padL - padR;
  const ph = h - padT - padB;
  const n = rows.length;
  const totals = rows.map((r) => modes.reduce((s, m) => s + (r.costs[m] ?? 0), 0));
  const maxT = niceCeil(Math.max(...totals, 1));
  const band = pw / Math.max(n, 1);
  const bw = band * 0.62;

  if (n === 0) {
    return (
      <svg viewBox={`0 0 ${w} 60`} style={svgStyle}>
        <text x={0} y={30} fontSize={12} fill="#5c5c64">
          no tagged spend in window
        </text>
      </svg>
    );
  }

  const grid = [];
  const steps = 4;
  for (let g = 0; g <= steps; g++) {
    const y = padT + (ph * g) / steps;
    const gv = maxT - (maxT * g) / steps;
    grid.push(
      <line key={`g${g}`} x1={padL} x2={w - padR} y1={y} y2={y} stroke="#17171b" strokeWidth={1} />,
      <text key={`t${g}`} x={padL - 10} y={y + 4} textAnchor="end" fontSize={12} fill="#5c5c64">
        ${axisLabel(gv, maxT / steps)}
      </text>,
    );
  }

  const every = Math.max(1, Math.ceil(n / 10));
  return (
    <svg viewBox={`0 0 ${w} ${h}`} style={svgStyle}>
      {grid}
      {rows.map((r, i) => {
        const x = padL + band * i + (band - bw) / 2;
        let cursor = padT + ph;
        return (
          <g key={r.date}>
            {modes.map((m) => {
              const v = r.costs[m] ?? 0;
              if (v <= 0) return null;
              const bh = Math.max((ph * v) / maxT, 1);
              cursor -= bh;
              return (
                <rect
                  key={m}
                  x={x}
                  y={cursor}
                  width={bw}
                  height={bh}
                  fill={MODE_COLORS[m] ?? "#6b7280"}
                />
              );
            })}
            {i % every === 0 && (
              <text x={x + bw / 2} y={h - 8} textAnchor="middle" fontSize={11} fill="#5c5c64">
                {fmtDay(r.date)}
              </text>
            )}
          </g>
        );
      })}
    </svg>
  );
}

// -------------------------------------------------------------------
// Weekly file-creation share (companion to the ratchet)
// -------------------------------------------------------------------

export function CreationShareChart({
  weeks,
}: {
  weeks: { week: string; pct: number; n: number }[];
}): JSX.Element {
  const w = 1240;
  const h = 180;
  const padL = 44;
  const padR = 170;
  const padT = 12;
  const padB = 40;

  if (weeks.length === 0) {
    return (
      <svg viewBox={`0 0 ${w} 60`} style={svgStyle}>
        <text x={0} y={30} fontSize={12} fill="#5c5c64">
          no measured weeks in window
        </text>
      </svg>
    );
  }

  const times = weeks.map((k) => Date.parse(k.week + "T00:00:00Z"));
  const minT = Math.min(...times);
  const maxT = Math.max(...times);
  const span = Math.max(maxT - minT, WEEK_MS);
  const maxPct = Math.max(50, Math.ceil(Math.max(...weeks.map((k) => k.pct)) / 10) * 10);
  const sx = (t: number) => padL + ((w - padL - padR) * (t - minT)) / span;
  const sy = (v: number) => padT + (h - padT - padB) * (1 - v / maxPct);
  const runs = contiguousRuns(weeks);

  return (
    <svg viewBox={`0 0 ${w} ${h}`} style={svgStyle}>
      {[0, 25, 50, ...(maxPct > 50 ? [maxPct] : [])].map((g) => (
        <g key={g}>
          <line x1={padL} x2={w - padR} y1={sy(g)} y2={sy(g)} stroke="#1c1c22" strokeWidth={1} />
          <text x={padL - 8} y={sy(g) + 4} textAnchor="end" fontSize={12} fill="#5c5c64">
            {g}%
          </text>
        </g>
      ))}
      {weekTicks(minT, maxT, (w - padL - padR) / span).map((d) => {
        const x = sx(Date.parse(d + "T00:00:00Z"));
        return (
          <g key={d}>
            <line x1={x} x2={x} y1={h - padB} y2={h - padB + 4} stroke="#2a2a32" strokeWidth={1} />
            <text x={x} y={h - padB + 17} textAnchor="middle" fontSize={12} fill="#5c5c64">
              {fmtDay(d)}
            </text>
          </g>
        );
      })}
      {runs.map((run, j) =>
        run.length > 1 ? (
          <polyline
            key={j}
            points={run
              .map((k) => `${sx(Date.parse(k.week + "T00:00:00Z")).toFixed(1)},${sy(k.pct).toFixed(1)}`)
              .join(" ")}
            fill="none"
            stroke="#f59e0b"
            strokeWidth={2}
          />
        ) : null,
      )}
      {weeks.map((k) => (
        <circle
          key={k.week}
          cx={sx(Date.parse(k.week + "T00:00:00Z"))}
          cy={sy(k.pct)}
          r={3}
          fill="#f59e0b"
        />
      ))}
      <text x={w - padR + 10} y={sy(weeks[weeks.length - 1].pct) + 4} fontSize={13} fill="#f59e0b">
        {weeks[weeks.length - 1].pct.toFixed(0)}% new files
      </text>
    </svg>
  );
}

// -------------------------------------------------------------------
// Pareto frontier: cost per clean delivery vs clean rate, per arm
// -------------------------------------------------------------------

/**
 * Two axes, because one cannot answer "is this arm worth it". An arm is only
 * beaten when something else is BOTH cheaper per clean delivery and cleaner;
 * anything not dominated stays on the frontier, and the frontier is the whole
 * recommendation. Ranking by either axis alone rewards either the cheapest
 * model or the most cautious one, and neither is the question.
 */
/**
 * Which arm earns its rate — the budget-slice heatmap.
 *
 * One row per arm, name on the left where nothing can collide with it (the
 * lesson from three failed scatters). Each budget column answers one plain
 * question: "if this arm's deliveries had to come in under $b, what share
 * would have arrived clean?" — the cost CURVE R(b), sliced at fixed budgets.
 * A row that stops changing has flatlined: more budget buys nothing. A row
 * still climbing keeps converting budget into clean work. Two arms with the
 * same $/clean can differ completely here — that is the point.
 */
export function CostCurveHeatmap({
  rows,
  budgets,
  frontier,
  coverage,
  hidden,
}: {
  rows: {
    arm: string;
    n: number;
    auc: number;
    costPerClean: number | null;
    slices: number[]; // R(b) per budget, 0..1
  }[];
  budgets: number[];
  frontier: string[];
  coverage: { covered: number; settled: number };
  hidden: number;
}): JSX.Element {
  const w = 1240;
  const labelW = 250;
  const dollarW = 84;
  const tailW = 128; // AUC + n
  const padT = 30;
  const rowH = 40;
  const gap = 6;
  const gridW = w - labelW - dollarW - tailW;
  const colW = gridW / Math.max(budgets.length, 1);
  const h = padT + Math.max(rows.length, 1) * rowH + 26;

  if (rows.length === 0) {
    return (
      <svg viewBox={`0 0 ${w} 60`} style={svgStyle}>
        <text x={0} y={30} fontSize={13} fill="#5c5c64">
          no arm has enough settled deliveries yet
        </text>
      </svg>
    );
  }

  const onFront = new Set(frontier);
  const x0 = labelW + dollarW;

  return (
    <svg viewBox={`0 0 ${w} ${h}`} style={svgStyle}>
      <text x={labelW + dollarW - 10} y={padT - 12} textAnchor="end" fontSize={12} fill="#5c5c64">
        $/clean
      </text>
      {budgets.map((b, i) => (
        <text
          key={b}
          x={x0 + i * colW + (colW - gap) / 2}
          y={padT - 12}
          textAnchor="middle"
          fontSize={12}
          fill="#5c5c64"
        >
          @${b}
        </text>
      ))}
      <text x={w - tailW + 34} y={padT - 12} textAnchor="end" fontSize={12} fill="#5c5c64">
        score
      </text>
      <text x={w - 4} y={padT - 12} textAnchor="end" fontSize={12} fill="#5c5c64">
        n
      </text>
      {rows.map((r, ri) => {
        const y = padT + ri * rowH;
        const front = onFront.has(r.arm);
        return (
          <g key={r.arm}>
            <text x={0} y={y + rowH / 2 + 4} fontSize={14} fill={front ? "#ededf0" : "#c9c9d0"}>
              {front ? "◆ " : ""}
              {r.arm.replace(/^claude-/, "")}
            </text>
            <text
              x={labelW + dollarW - 10}
              y={y + rowH / 2 + 4}
              textAnchor="end"
              fontSize={13}
              fill="#c9c9d0"
            >
              {r.costPerClean === null ? "—" : `$${Math.round(r.costPerClean)}`}
            </text>
            {r.slices.map((v, ci) => {
              const st = successCellStyle(v, r.n);
              const cx = x0 + ci * colW;
              return (
                <g key={ci}>
                  <rect x={cx} y={y + 4} width={colW - gap} height={rowH - 8} rx={3} fill={st.bg} />
                  <text
                    x={cx + (colW - gap) / 2}
                    y={y + rowH / 2 + 5}
                    textAnchor="middle"
                    fontSize={14}
                    fill={st.fg}
                  >
                    {Math.round(v * 100)}%
                  </text>
                </g>
              );
            })}
            <text
              x={w - tailW + 34}
              y={y + rowH / 2 + 4}
              textAnchor="end"
              fontSize={13}
              fill={front ? "#ededf0" : "#8a8a92"}
            >
              {r.auc.toFixed(2)}
            </text>
            <text x={w - 4} y={y + rowH / 2 + 4} textAnchor="end" fontSize={12} fill="#5c5c64">
              {r.n.toFixed(0)}
            </text>
          </g>
        );
      })}
      <text x={0} y={h - 6} fontSize={12} fill="#5c5c64">
        covers {fmtCount(coverage.covered)} of {fmtCount(coverage.settled)} deliveries
        {hidden > 0 ? ` · ${hidden} small arm${hidden === 1 ? "" : "s"} hidden` : ""}
      </text>
    </svg>
  );
}

// -------------------------------------------------------------------
// Two ways to win: price vs first-pass, uncertainty drawn as geometry
// -------------------------------------------------------------------

/**
 * Two ways to win — the simple read: UP passes CI on the first try, LEFT is
 * cheaper per shipped commit. Name and position only; everything else lives
 * in one caption line. Dot area carries sample size without saying so.
 *
 * `deflate` (family -> list/effective leverage, from configured subscription
 * plans) resolves the list-price caveat when present: the solid dot moves to
 * the EFFECTIVE price (list / leverage) and a hollow ring stays at list, so
 * the gap between ring and dot IS the subscription discount, drawn.
 */
export function PriceFirstPassChart({
  points,
  deflate,
}: {
  points: {
    /** "model / effort" — the label drawn beside the dot. */
    arm: string;
    model: string;
    effort: string;
    family: string;
    costPerClean: number;
    n: number;
    /** Local first-pass rate (0-1). */
    rate: number;
    /** Local checks behind the rate — the evidence the dot area encodes. */
    runs: number;
    listPriced: boolean;
  }[];
  deflate?: Record<string, number>;
}): JSX.Element {
  const w = 1240;
  const h = 400;
  const padL = 56;
  const padR = 30;
  const padT = 34;
  const padB = 46;
  const pw = w - padL - padR;
  const ph = h - padT - padB;

  if (points.length === 0) {
    return (
      <svg viewBox={`0 0 ${w} 60`} style={svgStyle}>
        <text x={0} y={30} fontSize={13} fill="#5c5c64">
          no arm clears both sample floors yet
        </text>
      </svg>
    );
  }

  // Effective price where a subscription covers the family; list otherwise.
  const effOf = (p: (typeof points)[number]) => {
    const lev = p.listPriced ? deflate?.[p.family] : undefined;
    return lev !== undefined && lev > 0 ? p.costPerClean / lev : p.costPerClean;
  };
  const xs = points.flatMap((p) => [p.costPerClean, effOf(p)]);
  const lo = 10 ** Math.floor(Math.log10(Math.min(...xs)));
  const hi = 10 ** Math.ceil(Math.log10(Math.max(...xs)));
  const lx = (v: number) =>
    padL + pw * ((Math.log10(Math.max(v, lo)) - Math.log10(lo)) / (Math.log10(hi) - Math.log10(lo)));
  const sy = (v: number) => padT + ph * (1 - v);

  const FAMILY_COLOR: Record<string, string> = {
    anthropic: "#d97757",
    openai: "#60a5fa",
    other: "#8a8a92",
  };

  const ticks: number[] = [];
  for (let d = lo; d <= hi; d *= 10) {
    for (const m of [1, 5]) if (d * m >= lo && d * m <= hi) ticks.push(d * m);
  }

  const maxRuns = Math.max(...points.map((p) => p.runs), 1);
  const rOf = (n: number) => 5 + 8 * Math.sqrt(Math.min(n, maxRuns) / maxRuns);

  // Push labels apart vertically; at ≤10 points this always resolves.
  const GAP = 22;
  const placed = [...points].map((p) => ({ p, y: sy(p.rate) })).sort((a, b) => a.y - b.y);
  for (let k = 1; k < placed.length; k++) {
    if (placed[k].y - placed[k - 1].y < GAP) placed[k].y = placed[k - 1].y + GAP;
  }
  const overflow = placed[placed.length - 1].y - (padT + ph);
  if (overflow > 0) for (const q of placed) q.y -= overflow;

  return (
    <svg viewBox={`0 0 ${w} ${h}`} style={svgStyle}>
      {[0, 0.25, 0.5, 0.75, 1].map((g) => (
        <g key={g}>
          <line x1={padL} x2={w - padR} y1={sy(g)} y2={sy(g)} stroke="#17171b" strokeWidth={1} />
          <text x={padL - 8} y={sy(g) + 4} textAnchor="end" fontSize={12} fill="#5c5c64">
            {Math.round(g * 100)}%
          </text>
        </g>
      ))}
      {ticks.map((v) => (
        <text
          key={v}
          x={lx(v)}
          y={h - padB + 18}
          textAnchor="middle"
          fontSize={12}
          fill="#5c5c64"
        >
          ${Math.round(v)}
        </text>
      ))}
      {/* The whole read, in two arrows. */}
      <text x={padL + 6} y={padT - 14} fontSize={13} fill="#8a8a92">
        ↑ passes its own checks on the first try
      </text>
      <text x={padL + 6} y={h - padB + 36} fontSize={13} fill="#8a8a92">
        ← cheaper per shipped commit
      </text>
      <text x={w - padR} y={h - padB + 36} textAnchor="end" fontSize={13} fill="#8a8a92">
        pricier →
      </text>
      {placed.map(({ p, y }) => {
        const col = FAMILY_COLOR[p.family] ?? FAMILY_COLOR.other;
        const cx = lx(effOf(p));
        const listX = lx(p.costPerClean);
        const cy = sy(p.rate);
        const r = rOf(p.runs);
        const flip = cx > w - padR - 160;
        const labX = flip ? cx - r - 8 : cx + r + 8;
        return (
          <g key={p.arm}>
            {listX - cx > 1 && (
              <g>
                <line
                  x1={cx + r}
                  x2={listX - r}
                  y1={cy}
                  y2={cy}
                  stroke={col}
                  strokeOpacity={0.35}
                  strokeWidth={1}
                  strokeDasharray="2 3"
                />
                <circle cx={listX} cy={cy} r={r} fill="none" stroke={col} strokeOpacity={0.45} />
              </g>
            )}
            <circle cx={cx} cy={cy} r={r} fill={col} fillOpacity={0.9} />
            {Math.abs(y - cy) > 4 && (
              <line
                x1={cx}
                y1={cy + (y > cy ? r : -r)}
                x2={flip ? labX - 2 : labX + 2}
                y2={y - 4}
                stroke="#2a2a32"
                strokeWidth={1}
              />
            )}
            <text
              x={labX}
              y={y}
              textAnchor={flip ? "end" : "start"}
              fontSize={14}
              fill="#ededf0"
            >
              {p.model.replace(/^claude-/, "").replace(/-\d{8}$/, "")}
              {p.effort !== "—" && <tspan fill="#8a8a92"> · {p.effort}</tspan>}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

/**
 * Local first-pass rate — the share of the agent's OWN test and build runs
 * that passed on the first try.
 *
 * Deliberately the plainest chart on the page: model name, one bar, the
 * count behind it. Right is better, and the sample size sits next to every
 * bar because a flawless 23-run score and a 97% over 371 are not the same
 * claim.
 */
export function LocalFirstPassChart({
  rows,
}: {
  rows: {
    model: string;
    /** Requested effort; "—" for harnesses that report none. */
    effort?: string;
    rate: number;
    passed: number;
    attempts: number;
    sessions: number;
  }[];
}): JSX.Element {
  const w = 1240;
  const labelW = 250;
  const valW = 210;
  const padT = 10;
  const rowH = 44;
  const x0 = labelW;
  const x1 = w - valW;
  const bw = x1 - x0;
  const h = padT * 2 + Math.max(rows.length, 1) * rowH + 24;

  if (rows.length === 0) {
    return (
      <svg viewBox={`0 0 ${w} 60`} style={svgStyle}>
        <text x={0} y={30} fontSize={13} fill="#5c5c64">
          no model has run enough local checks yet
        </text>
      </svg>
    );
  }

  return (
    <svg viewBox={`0 0 ${w} ${h}`} style={svgStyle}>
      {[0.9, 1].map((g) => (
        <line
          key={g}
          x1={x0 + bw * g}
          x2={x0 + bw * g}
          y1={padT}
          y2={padT + rows.length * rowH}
          stroke="#2a2a32"
          strokeDasharray="3 3"
          strokeWidth={1}
        />
      ))}
      <text x={x0 + bw * 0.9} y={padT + rows.length * rowH + 16} textAnchor="middle" fontSize={12} fill="#5c5c64">
        90%
      </text>
      {rows.map((r, i) => {
        const cy = padT + i * rowH + rowH / 2;
        // Green only once a model is getting it right nine times in ten.
        const col = r.rate >= 0.95 ? "#34d399" : r.rate >= 0.85 ? "#f59e0b" : "#f87171";
        return (
          <g key={`${r.model} ${r.effort ?? ""}`}>
            <text x={0} y={cy + 5} fontSize={15} fill="#c9c9d0">
              {r.model.replace(/^claude-/, "").replace(/-\d{8}$/, "")}
              {r.effort && r.effort !== "—" && (
                <tspan fill="#6b7280"> · {r.effort}</tspan>
              )}
            </text>
            <rect x={x0} y={cy - 10} width={bw} height={20} fill="#131317" />
            <rect x={x0} y={cy - 10} width={Math.max(bw * r.rate, 2)} height={20} fill={col} fillOpacity={0.85} />
            <text x={x1 + 12} y={cy + 5} fontSize={15} fill="#ededf0">
              {Math.round(r.rate * 100)}%
            </text>
            <text x={x1 + 66} y={cy + 5} fontSize={13} fill="#6b7280">
              {r.passed}/{r.attempts} checks · {r.sessions} sess
            </text>
          </g>
        );
      })}
    </svg>
  );
}

// -------------------------------------------------------------------
// Weekly $ per clean delivery — the headline over time
// -------------------------------------------------------------------

/**
 * Trailing weeks whose deliveries are all still inside the rework window
 * carry no rate and never will until they age. Drawn as a labelled pending
 * band rather than an empty tick, because an empty tick at the right-hand
 * edge reads as "this chart stopped working".
 */
function pendingTail(
  weeks: { week: string; costPerClean: number | null; pending: number }[],
): { from: string; deliveries: number; judgeable: string } | null {
  const tail: typeof weeks = [];
  for (let i = weeks.length - 1; i >= 0; i--) {
    if (weeks[i].costPerClean !== null) break;
    tail.unshift(weeks[i]);
  }
  const deliveries = tail.reduce((n, k) => n + k.pending, 0);
  if (tail.length === 0 || deliveries === 0) return null;
  const first = Date.parse(tail[0].week + "T00:00:00Z");
  return {
    from: tail[0].week,
    deliveries,
    // A week is judgeable once its LAST delivery has cleared the window:
    // seven days of deliveries plus one window of settling. Quoting the
    // earlier date promised a number that would not arrive.
    judgeable: new Date(first + (7 + REWORK_WINDOW_DAYS) * 86_400_000)
      .toISOString()
      .slice(0, 10),
  };
}

export function CostTrendChart({
  weeks,
}: {
  weeks: { week: string; costPerClean: number | null; clean: number; pending: number }[];
}): JSX.Element {
  const w = 1240;
  const h = 240;
  const padL = 62;
  const padR = 120;
  const padT = 14;
  const padB = 40;

  const measured = weeks.filter(
    (k): k is typeof k & { costPerClean: number } => k.costPerClean !== null,
  );
  if (measured.length === 0) {
    return (
      <svg viewBox={`0 0 ${w} 60`} style={svgStyle}>
        <text x={0} y={30} fontSize={13} fill="#5c5c64">
          no settled clean deliveries in window yet
        </text>
      </svg>
    );
  }

  const times = weeks.map((k) => Date.parse(k.week + "T00:00:00Z"));
  const minT = Math.min(...times);
  const maxT = Math.max(...times);
  const span = Math.max(maxT - minT, WEEK_MS);
  const maxY = niceCeil(Math.max(...measured.map((k) => k.costPerClean)));
  const sx = (t: number) => padL + ((w - padL - padR) * (t - minT)) / span;
  const sy = (v: number) => padT + (h - padT - padB) * (1 - v / maxY);

  // Weeks with no settled clean work break the line (pending or empty).
  const runs: (typeof measured)[] = [];
  let run: typeof measured = [];
  for (const k of weeks) {
    if (k.costPerClean === null) {
      if (run.length) runs.push(run);
      run = [];
    } else {
      run.push(k as (typeof measured)[number]);
    }
  }
  if (run.length) runs.push(run);

  return (
    <svg viewBox={`0 0 ${w} ${h}`} style={svgStyle}>
      {[0, 0.25, 0.5, 0.75, 1].map((g) => (
        <g key={g}>
          <line
            x1={padL}
            x2={w - padR}
            y1={sy(maxY * g)}
            y2={sy(maxY * g)}
            stroke="#17171b"
            strokeWidth={1}
          />
          <text x={padL - 8} y={sy(maxY * g) + 4} textAnchor="end" fontSize={12} fill="#5c5c64">
            ${axisLabel(maxY * g, maxY / 4)}
          </text>
        </g>
      ))}
      {weekTicks(minT, maxT, (w - padL - padR) / span).map((d) => (
        <text
          key={d}
          x={sx(Date.parse(d + "T00:00:00Z"))}
          y={h - padB + 17}
          textAnchor="middle"
          fontSize={12}
          fill="#5c5c64"
        >
          {fmtDay(d)}
        </text>
      ))}
      {runs.map((r, i) =>
        r.length > 1 ? (
          <polyline
            key={i}
            points={r
              .map((k) => `${sx(Date.parse(k.week + "T00:00:00Z")).toFixed(1)},${sy(k.costPerClean).toFixed(1)}`)
              .join(" ")}
            fill="none"
            stroke="#3b82f6"
            strokeWidth={2}
          />
        ) : null,
      )}
      {measured.map((k) => (
        <circle
          key={k.week}
          cx={sx(Date.parse(k.week + "T00:00:00Z"))}
          cy={sy(k.costPerClean)}
          r={3}
          fill="#3b82f6"
        />
      ))}
      <text
        x={w - padR + 10}
        y={sy(measured[measured.length - 1].costPerClean) + 4}
        fontSize={13}
        fill="#3b82f6"
      >
        ${Math.round(measured[measured.length - 1].costPerClean)}
      </text>
      {(() => {
        const p = pendingTail(weeks);
        if (p === null) return null;
        const x = sx(Date.parse(p.from + "T00:00:00Z"));
        return (
          <g>
            <rect
              x={x}
              y={padT}
              width={Math.max(w - padR - x, 0)}
              height={h - padT - padB}
              fill="#3b82f6"
              fillOpacity={0.06}
            />
            <line
              x1={x}
              x2={x}
              y1={padT}
              y2={h - padB}
              stroke="#3b82f6"
              strokeOpacity={0.3}
              strokeWidth={1}
              strokeDasharray="3 3"
            />
            <text x={x + 8} y={padT + 20} fontSize={12} fill="#6b7280">
              {p.deliveries} deliveries ripening · judgeable {fmtDay(p.judgeable)}
            </text>
          </g>
        );
      })()}
      <text x={padL + 6} y={padT + 4} fontSize={13} fill="#8a8a92">
        ↓ lower is better · shaded = too recent to judge yet
      </text>
    </svg>
  );
}
