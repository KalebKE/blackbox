import type { JSX } from "react";
import { fmtDay } from "@/lib/format";
import type { DailyRow } from "@/lib/metrics";
import type { CoverageEntry, ReasoningByEffort, ThinkingPoint } from "@/lib/discipline";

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

export function HeroChart({ rows }: { rows: DailyRow[] }): JSX.Element {
  const w = 1240;
  const h = 300;
  const padL = 60;
  const padR = 60;
  const padT = 20;
  const padB = 34;
  const pw = w - padL - padR;
  const ph = h - padT - padB;

  const tokVals = rows.map((r) => (r.tokens_per_sp == null ? null : r.tokens_per_sp / 1e6));
  const dolVals = rows.map((r) => r.cost_per_sp);
  const tokPresent = tokVals.filter((v): v is number => v != null);
  const dolPresent = dolVals.filter((v): v is number => v != null);
  const n = rows.length;

  if (n === 0 || tokPresent.length === 0) {
    return (
      <svg viewBox={`0 0 ${w} ${h}`} style={svgStyle}>
        <text x={w / 2} y={h / 2} textAnchor="middle" fontSize={12} fill="#5c5c64">
          no pointed work in window
        </text>
      </svg>
    );
  }

  const tLo = Math.floor(Math.min(...tokPresent) - 1);
  const tHi = Math.ceil(Math.max(...tokPresent) + 1);
  const dLo = Math.floor(Math.min(...dolPresent) - 0.5);
  const dHi = Math.ceil(Math.max(...dolPresent) + 0.5);
  const sx = (i: number) => padL + (pw * i) / Math.max(n - 1, 1);
  const syT = (v: number) => padT + ph * (1 - (v - tLo) / Math.max(tHi - tLo, 1e-9));
  const syD = (v: number) => padT + ph * (1 - (v - dLo) / Math.max(dHi - dLo, 1e-9));

  // Nil-ratio days break the polyline into segments (no interpolated lies).
  const segments = (vals: (number | null)[], sy: (v: number) => number): string[] => {
    const segs: string[] = [];
    let cur: string[] = [];
    vals.forEach((v, i) => {
      if (v == null) {
        if (cur.length > 1) segs.push(cur.join(" "));
        cur = [];
      } else {
        cur.push(`${sx(i)},${sy(v)}`);
      }
    });
    if (cur.length > 1) segs.push(cur.join(" "));
    return segs;
  };

  const grid = [];
  const steps = 4;
  for (let g = 0; g <= steps; g++) {
    const y = padT + (ph * g) / steps;
    const tv = tHi - ((tHi - tLo) * g) / steps;
    const dv = dHi - ((dHi - dLo) * g) / steps;
    grid.push(
      <line key={`g${g}`} x1={padL} x2={w - padR} y1={y} y2={y} stroke="#17171b" strokeWidth={1} />,
      <text key={`lt${g}`} x={padL - 10} y={y + 4} textAnchor="end" fontSize={12} fill="#5c5c64">
        {tv.toFixed(0)}M
      </text>,
      <text key={`rt${g}`} x={w - padR + 10} y={y + 4} textAnchor="start" fontSize={12} fill="#5c5c64">
        ${dv.toFixed(1)}
      </text>,
    );
  }

  const lastTokIdx = tokVals.reduce<number>((acc, v, i) => (v != null ? i : acc), -1);
  const lastDolIdx = dolVals.reduce<number>((acc, v, i) => (v != null ? i : acc), -1);
  const every = Math.ceil(n / 6);

  return (
    <svg viewBox={`0 0 ${w} ${h}`} style={svgStyle}>
      {grid}
      {rows.map((r, i) =>
        i % every === 0 ? (
          <text key={`x${i}`} x={sx(i)} y={h - 10} textAnchor="middle" fontSize={12} fill="#5c5c64">
            {fmtDay(r.date)}
          </text>
        ) : null,
      )}
      {segments(tokVals, syT).map((pts, i) => (
        <polyline key={`ts${i}`} points={pts} fill="none" stroke="#8b5cf6" strokeWidth={2} />
      ))}
      {segments(dolVals, syD).map((pts, i) => (
        <polyline key={`ds${i}`} points={pts} fill="none" stroke="#3b82f6" strokeWidth={2} />
      ))}
      {lastTokIdx >= 0 && (
        <circle cx={sx(lastTokIdx)} cy={syT(tokVals[lastTokIdx]!)} r={3.5} fill="#8b5cf6" />
      )}
      {lastDolIdx >= 0 && (
        <circle cx={sx(lastDolIdx)} cy={syD(dolVals[lastDolIdx]!)} r={3.5} fill="#3b82f6" />
      )}
    </svg>
  );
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
  const maxT = Math.max(Math.ceil(Math.max(...totalsM, 1) / 200) * 200, 200);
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
        {Math.round(gv)}M
      </text>,
    );
  }

  return (
    <svg viewBox={`0 0 ${w} ${h}`} style={svgStyle}>
      {grid}
      {rows.map((r, i) => {
        const x = padL + band * i + (band - bw) / 2;
        const bh = (ph * (r.billable / 1e6)) / maxT;
        const ch = (ph * (r.cached / 1e6)) / maxT;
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

function intensityColor(pct: number): string {
  if (pct >= 45) return "#34d399";
  if (pct >= 25) return "#f59e0b";
  return "#f87171";
}

export function IntensityBars({
  rows,
}: {
  rows: { model: string; share: number; estimated: boolean; n: number }[];
}): JSX.Element {
  const w = 1240;
  const labelW = 260;
  const valW = 110;
  const padT = 8;
  const rowH = 42;
  const x0 = labelW;
  const x1 = w - valW;
  const bw = x1 - x0;
  const mx = Math.max(0.5, ...rows.map((r) => r.share));
  const h = padT * 2 + Math.max(rows.length, 1) * rowH;

  return (
    <svg viewBox={`0 0 ${w} ${h}`} style={svgStyle}>
      {rows.length === 0 && (
        <text x={0} y={padT + 20} fontSize={13} fill="#5c5c64">
          no usage in window
        </text>
      )}
      {rows.map((r, i) => {
        const cy = padT + i * rowH + rowH / 2;
        const pct = r.share * 100;
        const col = intensityColor(pct);
        const bl = Math.max((bw * r.share) / mx, 1.5);
        return (
          <g key={i}>
            <text x={0} y={cy + 4} fontSize={14} fill="#c9c9d0">
              {r.model.replace(/^claude-/, "")}
            </text>
            <rect x={x0} y={cy - 9} width={bw} height={18} fill="#131317" />
            {r.estimated ? (
              <rect
                x={x0}
                y={cy - 9}
                width={bl}
                height={18}
                fill="none"
                stroke={col}
                strokeWidth={2}
                strokeDasharray="4 3"
              />
            ) : (
              <rect x={x0} y={cy - 9} width={bl} height={18} fill={col} />
            )}
            <text x={w} y={cy + 4} textAnchor="end" fontSize={15} fill="#ededf0">
              {r.estimated ? "~" : ""}
              {pct.toFixed(0)}%
            </text>
          </g>
        );
      })}
    </svg>
  );
}

// -------------------------------------------------------------------
// Edits without prior read hbars with band markers
// -------------------------------------------------------------------

export function EditsChart({
  rows,
}: {
  rows: { label: string; v: number; highlight?: boolean }[];
}): JSX.Element {
  const w = 1240;
  const labelW = 210;
  const valW = 90;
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
            <text
              x={w}
              y={cy + 4}
              textAnchor="end"
              fontSize={15}
              fontWeight={r.highlight ? 700 : 400}
              fill={r.highlight ? "#ededf0" : "#c9c9d0"}
            >
              {r.v.toFixed(1)}%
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
  rows: { label: string; review: number | null; ci: number | null; rework: number }[];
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
        return (
          <g key={i}>
            <text x={0} y={y + rowH / 2 + 4} fontSize={15} fill="#c9c9d0">
              {r.label}
            </text>
            <rect x={x0} y={y + 6} width={bw} height={14} fill="#131317" />
            <rect x={x0} y={y + 6} width={sxv(review)} height={14} fill="#34d399" />
            <text x={x1 + 10} y={y + 17} fontSize={14} fill="#8a8a92">
              review {r.review == null ? "—" : `${review}%`}
            </text>
            <rect x={x0} y={y + 28} width={bw} height={14} fill="#131317" />
            <rect x={x0} y={y + 28} width={sxv(ci)} height={14} fill="#3b82f6" />
            <text x={x1 + 10} y={y + 39} fontSize={14} fill="#8a8a92">
              CI {r.ci == null ? "—" : `${ci}%`} · rework {r.rework}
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
// Ratchet effect: per-repo edits-without-read trend with promotion markers
// -------------------------------------------------------------------

const TREND_PALETTE = ["#60a5fa", "#34d399", "#f59e0b", "#f87171", "#a78bfa", "#2dd4bf"];

export function EditsTrendChart({
  trends,
}: {
  trends: { repo: string; weeks: { week: string; pct: number; n: number }[]; events: { at: string; ref: string }[] }[];
}): JSX.Element {
  const w = 1240;
  const h = 300;
  const padL = 44;
  const padR = 170;
  const padT = 12;
  const padB = 34;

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
      {trends.map((t, i) => {
        const col = TREND_PALETTE[i % TREND_PALETTE.length];
        const pts = t.weeks.map((wk) => `${sx(Date.parse(wk.week + "T00:00:00Z")).toFixed(1)},${sy(wk.pct).toFixed(1)}`);
        return (
          <g key={t.repo}>
            {t.events.map((e, j) => (
              <line
                key={j}
                x1={sx(Date.parse(e.at))}
                x2={sx(Date.parse(e.at))}
                y1={padT}
                y2={h - padB}
                stroke={col}
                strokeDasharray="3 3"
                strokeWidth={1}
                opacity={0.55}
              />
            ))}
            {pts.length > 1 && (
              <polyline points={pts.join(" ")} fill="none" stroke={col} strokeWidth={2} strokeLinejoin="round" />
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
              {t.repo}
            </text>
          </g>
        );
      })}
      <text x={padL} y={h - 8} fontSize={12} fill="#5c5c64">
        weekly · dashed line = agent-rules promotion
      </text>
    </svg>
  );
}
