"use client";

import { useId, useMemo, useRef, useState } from "react";
import { CostSpread } from "./cost-spread";
import { niceCeil } from "./charts";
import {
  rankCandidates,
  filterTaskComparison,
  comparisonOptions,
  type ComparisonSelection,
  type ComparisonCell,
  type ComparisonControls,
  type ComparisonView,
  type QualificationReason,
  type TaskComparison,
} from "@/lib/deliveries/task-comparison";

import {
  billingLabels,
  billingModes,
  providerLabel,
  type BillingMode,
} from "@/lib/deliveries/execution-dimensions";

const money = (n: number | null) =>
  n === null
    ? "—"
    : new Intl.NumberFormat("en-US", {
        style: "currency",
        currency: "USD",
        maximumFractionDigits: 2,
      }).format(n);
const percent = (n: number | null) =>
  n === null ? "—" : `${Math.round(n * 100)}%`;
export function candidateColor(key: string) {
  let h = 2166136261;
  for (const c of key) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return `hsl(${(h >>> 0) % 360} 72% 66%)`;
}
export function candidateLabel(label: string) {
  return label
    .replace(/^Incomplete ·\s*/, "")
    .replace(/\s+\/\s+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
const reasonText = (
  reason: QualificationReason,
  controls: ComparisonControls,
) =>
  ({
    missing_price: "Price needed",
    unknown_outcome: "Unknown outcomes",
    no_successes: "No successes",
    small_sample: `Fewer than ${controls.min_outcomes} PRs`,
    below_target: `Success lower bound below ${controls.success_target}%`,
  })[reason];
const evidence = (cell: ComparisonCell) =>
  `${cell.successes} succeeded · ${cell.failures} failed${cell.unknown ? ` · ${cell.unknown} unknown` : ""} · ${money(cell.known_cost)}${cell.missing_cost ? " known" : ""} total spend · ${cell.mean_work_units.toFixed(2)} mean work units · 95% success interval ${cell.interval ? cell.interval.map(percent).join("–") : "—"}`;

export function TaskCostComparison({
  data,
  initialView = "models",
  initialBucket,
  initialTarget = 80,
  initialMinimum = 10,
  initialMetric = "efficiency",
  initialSelection = {},
}: {
  data: TaskComparison;
  initialView?: ComparisonView;
  initialBucket?: string;
  initialTarget?: number;
  initialMinimum?: number;
  initialMetric?: "efficiency" | "predictability";
  initialSelection?: ComparisonSelection;
}) {
  const startView =
    initialView === "workflows" && !data.workflows.length
      ? "combinations"
      : initialView;
  const [view, setView] = useState(startView);
  const viewLabel = view === "combinations" ? "model combinations" : view;
  const itemLabel =
    view === "models"
      ? "model"
      : view === "combinations"
        ? "model combination"
        : "workflow";
  const views: ComparisonView[] = [
    "models",
    "combinations",
    ...(data.workflows.length ? ["workflows" as const] : []),
  ];
  const [metric, setMetric] = useState(initialMetric);
  const defaultBucket = useMemo(
    () =>
      data.buckets.includes(initialBucket ?? "")
        ? initialBucket!
        : data.buckets
            .slice()
            .sort((a, b) =>
              data[startView].reduce(
                (sum, c) =>
                  sum +
                  (c.cells.find((x) => x.bucket === b)?.n ?? 0) -
                  (c.cells.find((x) => x.bucket === a)?.n ?? 0),
                0,
              ),
            )[0],
    [data, initialBucket, startView],
  );
  const [size, setSize] = useState(defaultBucket);
  const [target, setTarget] = useState(initialTarget);
  const [minimum, setMinimum] = useState(initialMinimum);
  const [targetInput, setTargetInput] = useState(String(initialTarget));
  const [minimumInput, setMinimumInput] = useState(String(initialMinimum));
  const [selection, setSelection] = useState(initialSelection);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const filtersId = useId();
  const tooltipId = useId();
  const chartRef = useRef<HTMLDivElement>(null);
  const [hoveredPoint, setHoveredPoint] = useState<{
    key: string;
    bucket: string;
    left: number;
    top: number;
    below: boolean;
  } | null>(null);
  const activeFilters =
    [
      selection.compare_provider,
      selection.compare_model,
      selection.compare_effort,
      selection.compare_billing,
    ].filter(Boolean).length +
    Number(target !== 80) +
    Number(minimum !== 10);
  const filtered = useMemo(
    () => filterTaskComparison(data, selection),
    [data, selection],
  );
  const options = useMemo(
    () => comparisonOptions(data, selection),
    [data, selection],
  );
  const [expanded, setExpanded] = useState<string | null>(null);
  const controls = { success_target: target, min_outcomes: minimum };
  const ranked = rankCandidates(filtered[view], size, controls);
  const byBucket = data.buckets.map((b) =>
    rankCandidates(filtered[view], b, controls),
  );
  const qualifyingKeys = new Set(
    byBucket.flatMap((rows) =>
      rows.filter((r) => r.qualified).map((r) => r.key),
    ),
  );
  const series = filtered[view].filter((c) => qualifyingKeys.has(c.key));
  const tooltipCandidate = series.find((c) => c.key === hoveredPoint?.key);
  const tooltipCell = byBucket
    .flat()
    .find(
      (r) =>
        r.qualified &&
        r.key === hoveredPoint?.key &&
        r.cell.bucket === hoveredPoint.bucket,
    )?.cell;
  const max = Math.max(
    ...byBucket.flatMap((rows) =>
      rows
        .filter((r) => r.qualified && qualifyingKeys.has(r.key))
        .map((r) => r.cell.cost_per_success!),
    ),
    1,
  );
  const magnitude = 10 ** Math.floor(Math.log10(max));
  const top = [1, 2, 2.5, 5, 10]
    .map((m) => m * magnitude)
    .find((n) => n >= max)!;
  const w = 1080,
    h = 316,
    left = 70,
    right = 28,
    bottom = 50,
    yTop = 30;
  const band = (w - left - right) / data.buckets.length;
  const x = (i: number) => left + band * (i + 0.5);
  const y = (cost: number) => yTop + (h - yTop - bottom) * (1 - cost / top);
  const qualified = ranked.filter((r) => r.qualified).length;
  const maxRankCost = Math.max(
    ...ranked
      .filter((r) => r.qualified || !qualified)
      .map((r) => r.cell.cost_per_work_unit ?? 0),
    1,
  );

  const spreadMaximum = niceCeil(
    Math.max(
      0,
      ...ranked.flatMap((r) => [
        r.cell.cost_distribution.p90 ?? 0,
        ...r.cell.cost_distribution.unsuccessful_costs,
        ...r.cell.cost_distribution.unknown_costs,
      ]),
    ),
  );

  function remember(changes: Record<string, string>) {
    const url = new URL(window.location.href);
    for (const [key, value] of Object.entries(changes))
      if (value) url.searchParams.set(key, value);
      else url.searchParams.delete(key);
    window.history.replaceState(null, "", url);
  }
  function selectSize(b: string) {
    setSize(b);
    setExpanded(null);
    remember({ compare_bucket: b });
  }

  function showPoint(element: SVGGElement, key: string, bucket: string) {
    const chart = chartRef.current?.getBoundingClientRect();
    if (!chart) return;
    const point = element.getBoundingClientRect();
    const halfWidth = Math.min(160, (chart.width - 16) / 2);
    const below = point.top < 140;
    setHoveredPoint({
      key,
      bucket,
      left: Math.max(
        halfWidth + 8,
        Math.min(
          point.left + point.width / 2 - chart.left,
          chart.width - halfWidth - 8,
        ),
      ),
      top: (below ? point.bottom + 8 : point.top - 8) - chart.top,
      below,
    });
  }

  function changeSelection(changes: ComparisonSelection) {
    const next = { ...selection, ...changes };
    setSelection(next);
    setExpanded(null);
    remember(
      Object.fromEntries(
        Object.entries(next).map(([key, value]) => [key, value ?? ""]),
      ),
    );
  }
  function resetFilters() {
    setSelection({});
    setTarget(80);
    setTargetInput("80");
    setMinimum(10);
    setMinimumInput("10");
    setExpanded(null);
    remember({
      compare_provider: "",
      compare_model: "",
      compare_effort: "",
      compare_billing: "",
      success_target: "",
      min_outcomes: "",
    });
  }
  function changeThreshold(
    kind: "target" | "minimum",
    raw: string,
    commit = false,
  ) {
    const min = kind === "target" ? 0 : 1,
      max = kind === "target" ? 100 : 100000;
    const previous = kind === "target" ? target : minimum;
    const n = raw.trim() === "" ? NaN : Number(raw);
    const valid =
      Number.isFinite(n) &&
      n >= min &&
      n <= max &&
      (kind === "target" || Number.isInteger(n));
    const value = valid
      ? n
      : commit
        ? Number.isFinite(n)
          ? Math.max(min, Math.min(max, kind === "minimum" ? Math.round(n) : n))
          : previous
        : null;
    const setInput = kind === "target" ? setTargetInput : setMinimumInput;
    setInput(commit && value !== null ? String(value) : raw);
    if (value !== null) {
      (kind === "target" ? setTarget : setMinimum)(value);
      remember({
        [kind === "target" ? "success_target" : "min_outcomes"]: String(value),
      });
    }
  }

  const rankingList = (rows: typeof ranked) => (
    <ol className="candidate-ranking">
      {rows.map((r, i) => (
        <li key={r.key} className={r.qualified ? "qualified" : "not-qualified"}>
          <button
            type="button"
            className="candidate-row"
            aria-expanded={expanded === r.key}
            onClick={() => setExpanded(expanded === r.key ? null : r.key)}
            title={`${r.label} · ${evidence(r.cell)}`}
          >
            <span className="candidate-name">
              <b>{r.qualified ? i + 1 : "—"}</b>
              <span>
                {candidateLabel(r.label)}
                {view === "workflows" && !r.observed && (
                  <small>Declared workflow</small>
                )}
                {!!r.reasons.length && (
                  <small>
                    {r.reasons
                      .map((reason) => reasonText(reason, controls))
                      .join(" · ")}
                  </small>
                )}
              </span>
            </span>
            {metric === "predictability" ? (
              <CostSpread
                distribution={r.cell.cost_distribution}
                color={candidateColor(r.key)}
                maximum={spreadMaximum}
              />
            ) : (
              <span className="candidate-cost">
                <i
                  style={{
                    width: `${Math.min(100, (100 * (r.cell.cost_per_work_unit ?? 0)) / maxRankCost)}%`,
                    background: candidateColor(r.key),
                  }}
                />
                <strong>{money(r.cell.cost_per_work_unit)}</strong>
              </span>
            )}
            <span className="candidate-success">
              {percent(r.cell.success_rate)}
              <small>
                {r.cell.successes}/{r.cell.outcomes}
              </small>
            </span>
            <span className="candidate-n">{r.cell.n}</span>
          </button>
          {expanded === r.key && (
            <div className="candidate-evidence">{evidence(r.cell)}</div>
          )}
        </li>
      ))}
    </ol>
  );

  return (
    <section
      className="efficiency-panel task-comparison"
      aria-label="Cost by task size"
    >
      <div className="comparison-heading">
        <h2>
          Cheapest {viewLabel} by task size <span>Historical estimates</span>
        </h2>
        <div className="comparison-actions">
          <div className="comparison-tabs" aria-label="Compare">
            {views.map((v) => (
              <button
                key={v}
                type="button"
                aria-pressed={view === v}
                onClick={() => {
                  setView(v);
                  setExpanded(null);
                  remember({ view: v });
                }}
              >
                {v === "models"
                  ? "Models"
                  : v === "combinations"
                    ? "Model combinations"
                    : "Workflows"}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="comparison-filter-toggle"
            aria-expanded={filtersOpen}
            aria-controls={filtersId}
            onClick={() => setFiltersOpen((open) => !open)}
          >
            <svg
              width="15"
              height="15"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              aria-hidden="true"
            >
              <path d="M2 4h12M2 12h12M6 1v6M10 9v6" />
            </svg>
            Filters
            {activeFilters > 0 && (
              <span className="comparison-filter-count">{activeFilters}</span>
            )}
          </button>
        </div>
      </div>
      <div
        id={filtersId}
        className="comparison-filter-panel"
        hidden={!filtersOpen}
      >
        <div className="comparison-selectors">
          <label title="Recorded provider, or model vendor when the provider wasn't captured.">
            Provider
            <select
              form="efficiency-filters"
              name="compare_provider"
              aria-label="Comparison provider"
              value={selection.compare_provider ?? ""}
              onChange={(e) =>
                changeSelection({
                  compare_provider: e.target.value,
                  compare_model: "",
                  compare_effort: "",
                })
              }
            >
              <option value="">All providers</option>
              {options.providers.map((p) => (
                <option key={p} value={p}>
                  {providerLabel(p)}
                </option>
              ))}
            </select>
          </label>
          <label>
            Model
            <select
              form="efficiency-filters"
              name="compare_model"
              aria-label="Comparison model"
              value={selection.compare_model ?? ""}
              onChange={(e) =>
                changeSelection({
                  compare_model: e.target.value,
                  compare_effort: "",
                })
              }
            >
              <option value="">All models</option>
              {options.models.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          </label>
          <label>
            Effort
            <select
              form="efficiency-filters"
              name="compare_effort"
              aria-label="Comparison effort"
              value={selection.compare_effort ?? ""}
              onChange={(e) =>
                changeSelection({ compare_effort: e.target.value })
              }
            >
              <option value="">All efforts</option>
              {options.efforts.map((e) => (
                <option key={e} value={e}>
                  {e === "unknown" ? "Unknown" : e}
                </option>
              ))}
            </select>
          </label>
          <label title="Recorded billing mode for the whole PR. Unknown means billing wasn't fully captured. Costs still use the selected cost basis.">
            Billing
            <select
              form="efficiency-filters"
              name="compare_billing"
              aria-label="Comparison billing"
              value={selection.compare_billing ?? ""}
              onChange={(e) =>
                changeSelection({
                  compare_billing: (e.target.value || undefined) as
                    BillingMode | undefined,
                })
              }
            >
              <option value="">All billing</option>
              {billingModes.map((b) => (
                <option key={b} value={b}>
                  {billingLabels[b]}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="comparison-controls">
          <label>
            Minimum success (lower bound){" "}
            <span>
              <input
                form="efficiency-filters"
                name="success_target"
                aria-label="Minimum success percent"
                type="number"
                min="0"
                max="100"
                step="0.1"
                value={targetInput}
                onChange={(e) => changeThreshold("target", e.target.value)}
                onBlur={(e) => changeThreshold("target", e.target.value, true)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    changeThreshold("target", e.currentTarget.value, true);
                  }
                }}
              />{" "}
              %
            </span>
          </label>
          <label>
            Minimum PRs{" "}
            <input
              form="efficiency-filters"
              name="min_outcomes"
              aria-label="Minimum PRs"
              type="number"
              min="1"
              max="100000"
              value={minimumInput}
              onChange={(e) => changeThreshold("minimum", e.target.value)}
              onBlur={(e) => changeThreshold("minimum", e.target.value, true)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  changeThreshold("minimum", e.currentTarget.value, true);
                }
              }}
            />
          </label>
          <span role="status">
            {qualified} qualifying {viewLabel} · $/successful task
          </span>
          {activeFilters > 0 && (
            <button
              type="button"
              className="comparison-filter-reset"
              onClick={resetFilters}
            >
              Reset filters
            </button>
          )}
          <input
            form="efficiency-filters"
            type="hidden"
            name="view"
            value={view}
          />
          <input
            form="efficiency-filters"
            type="hidden"
            name="compare_bucket"
            value={size ?? ""}
          />
        </div>
      </div>
      <div className="task-size-picker" aria-label="Task size in work units">
        {data.buckets.map((b, i) => (
          <button
            type="button"
            key={b}
            aria-pressed={size === b}
            onClick={() => selectSize(b)}
          >
            <strong>{b}</strong>
            <span>
              work units · {byBucket[i].filter((r) => r.qualified).length}{" "}
              qualify
            </span>
          </button>
        ))}
      </div>
      <div className="task-cost-overview">
        <div className="comparison-chart-caption">
          Cost by task size{" "}
          <span>↓ lower is better · all qualifying {viewLabel}</span>
        </div>
        <div className="task-cost-plot" ref={chartRef}>
          <div
            className="task-cost-scroll"
            onScroll={(e) => {
              const focused = e.currentTarget.querySelector<SVGGElement>(
                ".task-cost-point:focus",
              );
              if (focused)
                showPoint(focused, focused.dataset.key!, focused.dataset.bucket!);
              else setHoveredPoint(null);
            }}
          >
            <svg
              viewBox={`0 0 ${w} ${h}`}
              role="img"
              aria-label="Cost per successful task across task-size buckets"
              className="task-cost-chart"
            >
              <rect
                x={left + data.buckets.indexOf(size) * band}
                y={yTop - 8}
                width={band}
                height={h - yTop - bottom + 8}
                fill="var(--surface-band)"
              />
              {[0, 1, 2, 3, 4].map((i) => (
                <g key={i}>
                  <line
                    x1={left}
                    x2={w - right}
                    y1={y((top * i) / 4)}
                    y2={y((top * i) / 4)}
                    stroke="var(--chart-grid-strong)"
                  />
                  <text
                    x={left - 12}
                    y={y((top * i) / 4) + 5}
                    textAnchor="end"
                    fill="var(--text-secondary)"
                    fontSize="13"
                  >
                    {money((top * i) / 4)}
                  </text>
                </g>
              ))}
              {data.buckets.map((b, i) => (
                <g key={b}>
                  <text
                    x={x(i)}
                    y={h - 21}
                    textAnchor="middle"
                    fill={size === b ? "var(--text-axis-active)" : "var(--text-secondary)"}
                    fontSize="14"
                  >
                    {b}
                  </text>
                  {!byBucket[i].some((r) => r.qualified) && (
                    <text
                      x={x(i)}
                      y={y(0) - 16}
                      textAnchor="middle"
                      fill="var(--text-label)"
                      fontSize="12"
                    >
                      No qualifier
                    </text>
                  )}
                  <rect
                    x={left + i * band}
                    y={yTop}
                    width={band}
                    height={h - yTop}
                    fill="transparent"
                    role="button"
                    tabIndex={0}
                    aria-label={`Rank ${viewLabel} for ${b} work units`}
                    onClick={() => selectSize(b)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        selectSize(b);
                      }
                    }}
                  />
                </g>
              ))}
              {series.map((candidate) => {
                const cells = byBucket.map(
                  (rows) =>
                    rows.find((r) => r.key === candidate.key && r.qualified)
                      ?.cell,
                );
                return (
                  <g key={candidate.key} stroke={candidateColor(candidate.key)}>
                    {cells.map((cell, i) =>
                      cell && i > 0 && cells[i - 1] ? (
                        <line
                          key={`line-${i}`}
                          x1={x(i - 1)}
                          y1={y(cells[i - 1]!.cost_per_success!)}
                          x2={x(i)}
                          y2={y(cell.cost_per_success!)}
                          strokeWidth="2"
                          pointerEvents="none"
                        />
                      ) : null,
                    )}
                    {cells.map((cell, i) =>
                      cell ? (
                        <g
                          key={i}
                          className="task-cost-point"
                          data-key={candidate.key}
                          data-bucket={data.buckets[i]}
                          role="button"
                          tabIndex={0}
                          aria-label={`${candidateLabel(candidate.label)} · ${data.buckets[i]} work units · ${money(cell.cost_per_success)} / success`}
                          aria-describedby={
                            hoveredPoint?.key === candidate.key &&
                            hoveredPoint.bucket === data.buckets[i]
                              ? tooltipId
                              : undefined
                          }
                          onMouseEnter={(e) =>
                            showPoint(e.currentTarget, candidate.key, data.buckets[i])
                          }
                          onMouseLeave={() => setHoveredPoint(null)}
                          onFocus={(e) =>
                            showPoint(e.currentTarget, candidate.key, data.buckets[i])
                          }
                          onBlur={() => setHoveredPoint(null)}
                          onKeyDown={(e) => {
                            if (e.key === "Escape") setHoveredPoint(null);
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              selectSize(data.buckets[i]);
                            }
                          }}
                          onClick={() => selectSize(data.buckets[i])}
                          style={{ cursor: "pointer" }}
                        >
                          <circle
                            cx={x(i)}
                            cy={y(cell.cost_per_success!)}
                            r="12"
                            fill="transparent"
                            stroke="none"
                            pointerEvents="none"
                          />
                          <circle
                            cx={x(i)}
                            cy={y(cell.cost_per_success!)}
                            r={data.buckets[i] === size ? 6 : 4}
                            fill={candidateColor(candidate.key)}
                            stroke="var(--bg-page)"
                            strokeWidth="2"
                          />
                        </g>
                      ) : null,
                    )}
                  </g>
                );
              })}
            </svg>
          </div>
          {hoveredPoint && tooltipCandidate && tooltipCell && (
            <div
              id={tooltipId}
              role="tooltip"
              className={`task-cost-tooltip${hoveredPoint.below ? " below" : ""}`}
              style={{ left: hoveredPoint.left, top: hoveredPoint.top }}
            >
              <strong style={{ color: candidateColor(tooltipCandidate.key) }}>
                {candidateLabel(tooltipCandidate.label)}
              </strong>
              <span>
                {hoveredPoint.bucket} units · {money(tooltipCell.cost_per_success)} / success
              </span>
            </div>
          )}
        </div>
        {!!series.length && (
          <div className="comparison-legend" aria-label="Chart series">
            {series.map((c) => (
              <span key={c.key} title={c.label}>
                <i style={{ background: candidateColor(c.key) }} />
                {candidateLabel(c.label)}
              </span>
            ))}
          </div>
        )}
      </div>
      <div
        className={`bucket-ranking ${metric === "predictability" ? "predictability" : ""}`}
        aria-live="polite"
      >
        <h3>
          {size} work units{" "}
          <span>
            {qualified} qualifying {viewLabel} · ranked by cost per work unit
          </span>
        </h3>
        <div className="ranking-view-controls">
          <div className="comparison-tabs" aria-label="Ranking metric">
            {(["efficiency", "predictability"] as const).map((m) => (
              <button
                type="button"
                key={m}
                aria-pressed={metric === m}
                onClick={() => {
                  setMetric(m);
                  remember({ comparison_metric: m });
                }}
              >
                {m === "efficiency" ? "Cost / work unit" : "Cost predictability"}
              </button>
            ))}
          </div>
          {metric === "predictability" && (
            <span className="spread-legend">
              ● Median · ○ P90 · <b>× Unsuccessful</b> · ◇ Unknown
            </span>
          )}
        </div>
        <input
          form="efficiency-filters"
          type="hidden"
          name="comparison_metric"
          value={metric}
        />
        {metric === "predictability" && (
          <p className="spread-scale">
            Per-PR cost · shared scale $0–{money(spreadMaximum)} · ordered by
            cost per work unit
          </p>
        )}
        {!qualified && (
          <p className="no-qualifier">
            No qualifying {itemLabel} for this size.
          </p>
        )}
        {!!ranked.length && (
          <>
            <div className="ranking-columns" aria-hidden="true">
              <span>
                {view === "models"
                  ? "Model / reasoning"
                  : view === "combinations"
                    ? "Model combination"
                    : "Workflow"}
              </span>
              <span>
                {metric === "predictability"
                  ? "PR cost · median → P90"
                  : "$ / work unit ↓"}
              </span>
              <span>Success</span>
              <span>PRs</span>
            </div>
            {rankingList(ranked.filter((r) => r.qualified))}
            {ranked.length > qualified && (
              <details
                className="other-candidates"
                open={!qualified || undefined}
              >
                <summary>
                  {ranked.length - qualified} more {viewLabel} · below
                  thresholds / incomplete evidence
                </summary>
                {rankingList(ranked.filter((r) => !r.qualified))}
              </details>
            )}
          </>
        )}
        {!ranked.length && (
          <p className="comparison-muted">
            No sized {view === "models" ? "single-model" : itemLabel} PRs in
            this bucket.
          </p>
        )}
      </div>
    </section>
  );
}
