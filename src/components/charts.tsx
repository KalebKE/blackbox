import type { JSX } from "react";
import { fmtDay } from "@/lib/format";

const svgStyle = { width: "100%", height: "auto", display: "block" } as const;
const WEEK_MS = 7 * 86400 * 1000;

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

export function weekTicks(minT: number, maxT: number, pxPerMs: number, minPx = 64): string[] {
  // Keep tick labels aligned to Monday-start weeks.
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

/** The period that contains today, labelled by name ("This week") so it doesn't read as stale. */
export type CurrentPeriod = { week: string; label: string };
/** Minimum horizontal gap (px) between the in-progress label and a date tick. */
export const CURRENT_LABEL_CLEARANCE = 72;

export function CostTrendChart({
  weeks, label, valueLabel, current,
}: {
  label?: string; valueLabel?: (n:number)=>string; current?: CurrentPeriod;
  weeks: { week: string; costPerClean: number | null; href?:string; coverage?:string; coverageCount?:number; totalCount?:number }[];
}): JSX.Element {
  const w = 1240;
  const hasCoverage=weeks.some(k=>k.totalCount!==undefined);
  const h = hasCoverage?260:240;
  const padL = 62;
  const padR = 120;
  const padT = 14;
  const padB = hasCoverage?60:40;

  const measured = weeks.filter(
    (k): k is typeof k & { costPerClean: number } => k.costPerClean !== null,
  );
  if (measured.length === 0) {
    return (
      <svg viewBox={`0 0 ${w} 60`} style={svgStyle}>
        <text x={0} y={30} fontSize={13} fill="var(--text-faint)">
          no comparable deliveries in this window
        </text>
      </svg>
    );
  }

  const times = weeks.map((k) => Date.parse(k.week + "T00:00:00Z"));
  const minT = Math.min(...times);
  const maxT = Math.max(...times);
  const span = Math.max(maxT - minT, WEEK_MS);
  const maxY = niceCeil(Math.max(...measured.map((k) => k.costPerClean)));
  // Coverage bars are centred on each period; inset the first and last by half a bar so they clear the axis labels.
  const coverageWidth = Math.max(2, Math.min(36, (w - padL - padR) / Math.max(weeks.length, 1) - 2));
  const inset = hasCoverage ? coverageWidth / 2 : 0;
  const plotW = w - padL - padR - 2 * inset;
  const sx = (t: number) => padL + inset + (plotW * (t - minT)) / span;
  const sy = (v: number) => padT + (h - padT - padB) * (1 - v / maxY);

  // Missing measurements break the line.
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
            stroke="var(--chart-grid)"
            strokeWidth={1}
          />
          <text x={padL - 8} y={sy(maxY * g) + 4} textAnchor="end" fontSize={12} fill="var(--text-faint)">
            ${axisLabel(maxY * g, maxY / 4)}
          </text>
        </g>
      ))}
      {(() => {
        const live = current && weeks.some((k) => k.week === current.week) ? current : undefined;
        const at = (d: string) => sx(Date.parse(d + "T00:00:00Z"));
        const ticks = weekTicks(minT, maxT, plotW / span)
          .filter((d) => !live || Math.abs(at(d) - at(live.week)) >= CURRENT_LABEL_CLEARANCE)
          .map((d) => ({ key: d, x: at(d), text: fmtDay(d) }));
        if (live) ticks.push({ key: `current:${live.week}`, x: at(live.week), text: live.label });
        return ticks.map((t) => (
          <text
            key={t.key}
            x={t.x}
            y={h - padB + 17}
            textAnchor="middle"
            fontSize={12}
            fill="var(--text-faint)"
          >
            {t.text}
          </text>
        ));
      })()}
      {weeks.filter(k=>k.costPerClean===null&&k.coverage).map(k=><a key={`gap:${k.week}`} href={k.href} data-missing-period={k.week}><title>{k.coverage}</title><text x={sx(Date.parse(k.week+'T00:00:00Z'))} y={h-padB-7} textAnchor="middle" fontSize={14} fill="var(--text-label)">?</text></a>)}
      {runs.map((r, i) =>
        r.length > 1 ? (
          <polyline
            key={i}
            points={r
              .map((k) => `${sx(Date.parse(k.week + "T00:00:00Z")).toFixed(1)},${sy(k.costPerClean).toFixed(1)}`)
              .join(" ")}
            fill="none"
            stroke="var(--series-trend)"
            strokeWidth={2}
          />
        ) : null,
      )}
      {measured.map((k) => (
        <a key={k.week} href={k.href}><circle
          cx={sx(Date.parse(k.week + "T00:00:00Z"))}
          cy={sy(k.costPerClean)} r={4} fill="var(--series-trend)">
          <title>{`${k.week}: ${valueLabel?valueLabel(k.costPerClean):'$'+k.costPerClean.toFixed(2)}${k.coverage?' · '+k.coverage:''}`}</title>
        </circle></a>
      ))}
      {hasCoverage&&<g aria-label="PR coverage"><text x={padL-8} y={h-8} textAnchor="end" fontSize={9} fill="var(--text-label)">Coverage</text>{weeks.map(k=>{const x=sx(Date.parse(k.week+'T00:00:00Z')),width=coverageWidth,fraction=k.totalCount?Math.min(1,(k.coverageCount??0)/k.totalCount):0;return <a key={`coverage:${k.week}`} href={k.href}><g><title>{k.coverage}</title><rect x={x-width/2} y={h-15} width={width} height={7} fill="var(--chart-track)"/><rect x={x-width/2} y={h-15} width={width*fraction} height={7} fill="var(--accent-blue)"/></g></a>;})}</g>}
      <text
        x={w - padR + 10}
        y={sy(measured[measured.length - 1].costPerClean) + 4}
        fontSize={13}
        fill="var(--series-trend)"
      >
        {valueLabel ? valueLabel(measured[measured.length - 1].costPerClean) : '$'+Math.round(measured[measured.length - 1].costPerClean)}
      </text>
      <text x={padL + 6} y={padT + 4} fontSize={13} fill="var(--text-muted)">
        {label ?? "↓ lower is better"}
      </text>
    </svg>
  );
}
