"use client";

import { useId, useState } from "react";
import {
  CostTrendChart,
  CURRENT_LABEL_CLEARANCE,
  niceCeil,
  type CurrentPeriod,
} from "./charts";
import { fmtDay } from "@/lib/format";
import type { MergeSpend } from "@/lib/deliveries/insights";

export type TimelineView = "efficiency" | "spend" | "work";
export interface TimelinePoint {
  week: string;
  efficiency: number | null;
  spend: number | null;
  n: number;
  unscored: number;
  totalCount: number;
  coverage: string;
  href: string;
  outcomes: MergeSpend | null;
  work: { bucket: string; work_units: number; deliveries: number }[];
}
const money = (n: number) =>
  new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 2,
  }).format(n);
const number = (n: number) =>
  n.toLocaleString("en-US", { maximumFractionDigits: 1 });
const sizeColors = [
  "var(--size-1)",
  "var(--size-2)",
  "var(--size-3)",
  "var(--size-4)",
  "var(--size-5)",
  "var(--size-6)",
  "var(--size-7)",
];
const mergedColor = "var(--series-merged)",
  unmergedColor = "var(--series-unmerged)",
  workColor = "var(--series-work)";
function periodLink(href: string, view: TimelineView) {
  const url = new URL(href, "http://blackbox.local");
  url.searchParams.set("timeline", view);
  return url.pathname + url.search;
}

type BarPeriod = {
  week: string;
  href: string;
  values: number[];
  missing: boolean;
  unavailable: boolean;
  detail: string;
};
function StackedTimeline({
  periods,
  colors,
  label,
  currency,
  current,
  overlay,
}: {
  periods: BarPeriod[];
  colors: string[];
  label: string;
  currency: boolean;
  current?: CurrentPeriod;
  /** A second series plotted as a line against its own right-hand axis. */
  overlay?: { values: (number | null)[]; color: string; label: string };
}) {
  const hatch = useId().replace(/:/g, "");
  const [focused, setFocused] = useState<string | null>(null);
  if (!periods.some((p) => !p.unavailable))
    return (
      <div className="chart-empty">No comparable PRs in this selection.</div>
    );
  const w = 1240,
    h = 240,
    left = 62,
    right = 120,
    top = 14,
    bottom = 42;
  const plotWidth = w - left - right,
    plotHeight = h - top - bottom;
  const ceiling = niceCeil(
    Math.max(...periods.map((p) => p.values.reduce((s, n) => s + n, 0)), 0),
  );
  const barWidth = Math.min(
    30,
    (plotWidth / Math.max(periods.length, 1)) * 0.72,
  );
  // Centre the outer bars half a bar inside the plot so they don't cover the axis labels.
  const inset = barWidth / 2;
  const x = (i: number) =>
    left +
    inset +
    (periods.length === 1
      ? plotWidth / 2 - inset
      : (i * (plotWidth - 2 * inset)) / (periods.length - 1));
  const y = (n: number) => top + plotHeight * (1 - n / ceiling);
  const overlayCeiling = overlay
    ? niceCeil(Math.max(0, ...overlay.values.map((v) => v ?? 0)))
    : 1;
  const y2 = (n: number) => top + plotHeight * (1 - n / overlayCeiling);
  // Unmeasured periods break the line rather than dipping to zero.
  const overlayRuns: { i: number; v: number }[][] = [];
  overlay?.values.forEach((v, i) => {
    if (v === null) overlayRuns.push([]);
    else {
      if (!overlayRuns.length) overlayRuns.push([]);
      overlayRuns.at(-1)!.push({ i, v });
    }
  });
  const tickEvery = Math.max(1, Math.ceil(periods.length / 11));
  const live = periods.findIndex((p) => p.week === current?.week);
  const tick = (i: number) =>
    i === live ||
    ((live < 0 || Math.abs(x(i) - x(live)) >= CURRENT_LABEL_CLEARANCE) &&
      (i % tickEvery === 0 ||
        (i === periods.length - 1 && i % tickEvery >= tickEvery / 2)));
  const format = currency
    ? (value: number) =>
        new Intl.NumberFormat("en-US", {
          style: "currency",
          currency: "USD",
          maximumFractionDigits: ceiling < 10 ? 2 : ceiling < 100 ? 1 : 0,
        }).format(value)
    : number;
  return (
    <>
      <div className="timeline-chart-scroll">
        <svg
          className="stacked-timeline"
          viewBox={`0 0 ${w} ${h}`}
          role="img"
          aria-label={label}
        >
          <defs>
            <pattern
              id={hatch}
              width="6"
              height="6"
              patternUnits="userSpaceOnUse"
            >
              <path
                d="M-1 1l2-2M0 6l6-6M5 7l2-2"
                stroke="var(--hatch)"
                strokeOpacity=".55"
              />
            </pattern>
          </defs>
          {[0, 0.25, 0.5, 0.75, 1].map((f) => (
            <g key={f}>
              <line
                x1={left}
                x2={w - right}
                y1={y(ceiling * f)}
                y2={y(ceiling * f)}
                stroke="var(--chart-grid-strong)"
              />
              <text
                x={left - 9}
                y={y(ceiling * f) + 4}
                fill="var(--text-secondary)"
                textAnchor="end"
                fontSize="12"
              >
                {format(ceiling * f)}
              </text>
              {overlay && (
                <text
                  x={w - right + 9}
                  y={y(ceiling * f) + 4}
                  fill={overlay.color}
                  textAnchor="start"
                  fontSize="12"
                  data-axis="work"
                >
                  {number(overlayCeiling * f)}
                </text>
              )}
            </g>
          ))}
          {periods.map((p, i) => {
            let accumulated = 0;
            const segments = p.values.map((value, j) => {
              accumulated += value;
              return (
                <rect
                  key={j}
                  x={x(i) - barWidth / 2}
                  y={y(accumulated)}
                  width={barWidth}
                  height={(plotHeight * value) / ceiling}
                  fill={colors[j % colors.length]}
                  data-series={j}
                />
              );
            });
            return (
              <g key={p.week}>
                <a
                  href={p.href}
                  aria-label={p.detail}
                  onFocus={() => setFocused(p.week)}
                  onMouseEnter={() => setFocused(p.week)}
                  data-period={p.week}
                  data-incomplete={p.missing || undefined}
                >
                  <title>{p.detail}</title>
                  <rect
                    x={x(i) - Math.max(barWidth, 14) / 2}
                    y={top}
                    width={Math.max(barWidth, 14)}
                    height={plotHeight}
                    fill="transparent"
                  />
                  {!p.unavailable && segments}
                  {p.missing && !p.unavailable && (
                    <rect
                      x={x(i) - barWidth / 2}
                      y={y(accumulated)}
                      width={barWidth}
                      height={(plotHeight * accumulated) / ceiling}
                      fill={`url(#${hatch})`}
                    />
                  )}
                  {(p.unavailable || p.missing) && (
                    <text
                      x={x(i)}
                      y={y(p.unavailable ? 0 : accumulated) - 7}
                      textAnchor="middle"
                      fill={p.missing ? "var(--accent-amber)" : "var(--text-label)"}
                      fontSize="13"
                    >
                      {p.unavailable ? "?" : "≥"}
                    </text>
                  )}
                  {!p.unavailable && !p.missing && accumulated === 0 && (
                    <circle cx={x(i)} cy={y(0)} r="2" fill="var(--text-secondary)" />
                  )}
                </a>
                {tick(i) && (
                  <text
                    x={x(i)}
                    y={h - 18}
                    textAnchor="middle"
                    fill="var(--text-secondary)"
                    fontSize="12"
                  >
                    {i === live ? current!.label : fmtDay(p.week)}
                  </text>
                )}
              </g>
            );
          })}
          {overlay && (
            <g aria-label={overlay.label} pointerEvents="none">
              {overlayRuns
                .filter((run) => run.length > 1)
                .map((run) => (
                  <polyline
                    key={run[0].i}
                    points={run
                      .map(({ i, v }) => `${x(i).toFixed(1)},${y2(v).toFixed(1)}`)
                      .join(" ")}
                    fill="none"
                    stroke={overlay.color}
                    strokeWidth="2"
                  />
                ))}
              {overlayRuns.flat().map(({ i, v }) => (
                <circle
                  key={i}
                  cx={x(i)}
                  cy={y2(v)}
                  r="3"
                  fill={overlay.color}
                  data-work-point={v}
                />
              ))}
            </g>
          )}
        </svg>
      </div>
      <p className="chart-period-detail" aria-live="polite">
        {periods.find((p) => p.week === focused)?.detail ?? "\u00a0"}
      </p>
    </>
  );
}

export function EfficiencyTimeline({
  series,
  spend,
  buckets,
  initialView = "efficiency",
  success,
  current,
}: {
  series: TimelinePoint[];
  spend: MergeSpend;
  buckets: string[];
  initialView?: TimelineView;
  success: "merged" | "clean";
  current?: CurrentPeriod;
}) {
  const [view, setView] = useState(initialView);
  const title = {
    efficiency: "Cost per work unit over time",
    spend: "PR spend over time",
    work: "Work delivered over time",
  }[view];
  const unscored = series.reduce((sum, row) => sum + row.unscored, 0);
  const missingPrices =
    spend.merged.missing_records + spend.unmerged.missing_records;
  const bars: BarPeriod[] = series.map((row) => ({
    week: row.week,
    href: periodLink(row.href, view),
    values: buckets.map(
      (b) => row.work.find((w) => w.bucket === b)?.work_units ?? 0,
    ),
    missing: row.unscored > 0,
    unavailable: !row.n,
    detail: `${row.week}: ${number(row.work.reduce((sum, w) => sum + w.work_units, 0))} work units${row.unscored ? ` · ${row.unscored} successful PRs unsized` : ""} · ${row.work
      .filter((w) => w.deliveries)
      .map((w) => `${w.bucket}: ${number(w.work_units)} units`)
      .join(" · ")}`,
  }));
  const delivered = series.map((row) =>
    row.n ? row.work.reduce((sum, w) => sum + w.work_units, 0) : null,
  );
  const outcomeBars: BarPeriod[] = series.map((row, i) => {
    const o = row.outcomes,
      work =
        delivered[i] === null
          ? ""
          : ` · ${row.unscored ? "≥ " : ""}${number(delivered[i]!)} work units delivered`,
      missing =
        (o?.merged.missing_records ?? 0) + (o?.unmerged.missing_records ?? 0) >
        0;
    return {
      week: row.week,
      href: periodLink(row.href, view),
      values: [o?.merged.known_usd ?? 0, o?.unmerged.known_usd ?? 0],
      missing,
      unavailable: !row.n,
      detail: !row.n
        ? `${row.week}: no comparable PRs`
        : `${row.week}: ${money(o!.merged.known_usd)} merged · ${money(o!.unmerged.known_usd)} closed unmerged${work}${missing ? " · known spend only; prices missing" : ""}`,
    };
  });
  return (
    <>
      <section className="efficiency-panel" aria-label="Delivery timeline">
        <div className="timeline-heading">
          <h2>{title}</h2>
          <div className="comparison-tabs" aria-label="Timeline metric">
            {(["efficiency", "spend", "work"] as const).map((metric) => (
              <button
                type="button"
                key={metric}
                aria-pressed={view === metric}
                onClick={() => {
                  setView(metric);
                  const url = new URL(window.location.href);
                  url.searchParams.set("timeline", metric);
                  window.history.replaceState(null, "", url);
                }}
              >
                {metric === "work"
                  ? "Work delivered"
                  : metric === "spend"
                    ? "Spend"
                    : "Efficiency"}
              </button>
            ))}
          </div>
        </div>
        <input
          type="hidden"
          form="efficiency-filters"
          name="timeline"
          value={view}
        />
        {view === "work" ? (
          <>
            <div className="timeline-legend" aria-label="Work-unit buckets">
              {buckets.map((b, i) => (
                <span key={b}>
                  <i
                    style={{ background: sizeColors[i % sizeColors.length] }}
                  />
                  {b} units
                </span>
              ))}
              <span className="timeline-note">
                {success === "clean" ? "Verified-clean PRs" : "Merged PRs"}
                {unscored ? ` · ${unscored} unsized` : ""}
              </span>
            </div>
            <StackedTimeline
              periods={bars}
              colors={sizeColors}
              label="Delivered work units by task size over time"
              current={current}
              currency={false}
            />
          </>
        ) : (
          <>
            <div className="timeline-note timeline-direction">
              {view === "efficiency" ? "↓ lower is better" : "Selected PR cost"}{" "}
              · ?{" "}
              {view === "efficiency"
                ? "no comparable PRs"
                : "no complete price"}
            </div>
            {series.some(
              (row) =>
                (view === "efficiency" ? row.efficiency : row.spend) !== null,
            ) ? (
              <div className="timeline-chart-scroll">
                <CostTrendChart
                  label=""
                  current={current}
                  valueLabel={money}
                  weeks={series.map((row) => ({
                    week: row.week,
                    costPerClean:
                      view === "efficiency" ? row.efficiency : row.spend,
                    href: periodLink(row.href, view),
                    coverage: row.coverage,
                    coverageCount: row.n,
                    totalCount: row.totalCount,
                  }))}
                />
              </div>
            ) : (
              <div className="chart-empty">
                No comparable PRs in this selection.
              </div>
            )}
          </>
        )}
      </section>
      <section
        className="efficiency-panel spend-outcomes"
        aria-label="Spend by merge outcome"
      >
        <div className="timeline-heading">
          <h2>Spend by merge outcome</h2>
          <p className="unmerged-total">
            <strong>
              {spend.unmerged.missing_records ? "≥ " : ""}
              {money(spend.unmerged.known_usd)}
            </strong>{" "}
            closed unmerged
            {spend.unmerged_share !== null
              ? ` · ${(100 * spend.unmerged_share).toFixed(1)}% of spend`
              : ""}
          </p>
        </div>
        <div className="timeline-legend">
          <span>
            <i style={{ background: mergedColor }} />
            Merged
          </span>
          <span>
            <i style={{ background: unmergedColor }} />
            Closed unmerged
          </span>
          <span>
            <i className="timeline-line-key" style={{ background: workColor }} />
            Work units delivered (right axis)
          </span>
          {missingPrices > 0 && (
            <span className="timeline-note">
              Hatched bars show known spend · {missingPrices} unpriced records
            </span>
          )}
        </div>
        <StackedTimeline
          periods={outcomeBars}
          colors={[mergedColor, unmergedColor]}
          overlay={{
            values: delivered,
            color: workColor,
            label: "Work units delivered",
          }}
          label="PR spend split into merged and closed-unmerged costs over time"
          current={current}
          currency
        />
      </section>
    </>
  );
}
