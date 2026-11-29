import Link from "next/link";
import { redirect } from "next/navigation";
import { BlackboxSettings } from "@/components/blackbox-settings";
import { DashboardFilters } from "@/components/dashboard-filters";
import { EfficiencyRefresh } from "@/components/efficiency-refresh";
import { EfficiencyTimeline } from "@/components/efficiency-timeline";
import {
  analyzeDashboard,
  configuredProfile,
  efficiencyQuery,
  period,
  readEfficiency,
} from "@/lib/deliveries/efficiency";
import { modelCombination } from "@/lib/deliveries/execution-dimensions";
import { TaskCostComparison } from "@/components/task-cost-comparison";
import { startBackgroundScan } from "@/lib/ingest";
import "./efficiency.css";
export const dynamic = "force-dynamic";
export const metadata = { title: "Efficiency — blackbox" };
const dollars = (n: number | null) =>
  n === null
    ? "—"
    : new Intl.NumberFormat("en-US", {
        style: "currency",
        currency: "USD",
        maximumFractionDigits: 2,
      }).format(n);
const number = (n: number) =>
  n.toLocaleString(undefined, { maximumFractionDigits: 1 });
const percent = (n: number | null) =>
  n === null ? "—" : `${Math.round(n * 100)}%`;
const short = (s: string) =>
  s
    .replace(/^Incomplete ·\s*/, "")
    .split(/\s*\/\s*/)
    .filter((part) => !["claude-code", "codex", "antigravity", "skeleton-crew"].includes(part))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const params = await searchParams;
  startBackgroundScan();
  const parsed = efficiencyQuery.safeParse({
    ...params,
    window: params.window ?? "all",
    cohort: params.cohort ?? "comparable",
  });
  if (!parsed.success)
    return (
      <main className="efficiency-page">
        <Link href="/">Clear filters</Link>
      </main>
    );
  const filters = parsed.data,
    s = readEfficiency(filters.configuration);
  if (!s)
    return (
      <main className="efficiency-page">
        <header className="efficiency-title">
          <h1>Efficiency</h1>
          <div className="efficiency-actions">
            <BlackboxSettings />
            <EfficiencyRefresh />
          </div>
        </header>
        <p>Loading history…</p>
      </main>
    );
  const link = (changes: Record<string, string | undefined>) =>
    "/?" +
    new URLSearchParams(
      Object.entries({ ...params, ...changes }).filter(
        (x): x is [string, string] => typeof x[1] === "string" && !!x[1],
      ),
    );
  // Live reconciliation can invalidate a model selection. Never hide an active filter behind “All”.
  if (
    filters.model &&
    !s.facts.some((f) => f.models.some((m) => m.key === filters.model))
  )
    redirect(link({ model: undefined, bucket: undefined, period: undefined }));
  if (filters.workflow && !s.facts.some((f) => f.workflow === filters.workflow))
    redirect(
      link({ workflow: undefined, bucket: undefined, period: undefined }),
    );
  if (filters.workflow) {
    const previous = s.facts.find((f) => f.workflow === filters.workflow);
    if (previous && !previous.workflowIdentity)
      redirect(
        link({
          workflow: undefined,
          combination: modelCombination(
            previous.models,
            !!previous.unknownModel,
          )?.key,
        }),
      );
  }
  let data, all;
  try {
    const profile = configuredProfile();
    data = analyzeDashboard(s, filters, profile);
    all = analyzeDashboard(s, { ...filters, cohort: "all" }, profile);
  } catch {
    return (
      <main className="efficiency-page">
        <Link href="/">Reset score version</Link>
      </main>
    );
  }
  const trend = all.activity_trend.map((w) => {
    const compared = data.trend.find((t) => t.date === w.date);
    return {
      week: w.date,
      efficiency: compared?.efficiency ?? null,
      spend: compared?.n && !compared.missing_cost ? compared.known_cost : null,
      n: compared?.n ?? 0,
      unscored: compared?.unscored_successes ?? 0,
      outcomes: compared?.spend_by_outcome ?? null,
      work: compared?.work_by_size ?? [],
      totalCount: w.total,
      href: link({
        period: w.date,
        cohort: compared?.efficiency != null ? filters.cohort : "all",
      }),
      coverage: `${w.date}: ${compared?.n ?? 0}/${w.total} PRs compared; ${w.linked} have model/cost links`,
    };
  });
  // The newest bucket is still filling; name it so a Monday-start label doesn't read as stale.
  const today = period(new Date().toISOString(), filters);
  const current =
    trend.at(-1)?.week === today
      ? { week: today, label: filters.interval === "day" ? "Today" : "This week" }
      : undefined;
  const fleetLabel =
    filters.basis === "api_equivalent_usd"
      ? "Fleet API-equivalent"
      : filters.basis === "charged_usd"
        ? "Fleet reported cost"
        : "Fleet marginal cost";
  const currentFilters = [
    filters.model &&
      all.options.models.find(([key]) => key === filters.model)?.[1],
    filters.workflow && short(filters.workflow),
    filters.combination &&
      all.options.combinations.find(
        ([key]) => key === filters.combination,
      )?.[1],
    filters.bucket &&
      (filters.bucket === "Unsized"
        ? "Unsized tasks"
        : `${filters.bucket} work units`),
    filters.period,
  ].filter(Boolean);
  return (
    <main className="efficiency-page">
      <header className="efficiency-title">
        <h1>Efficiency</h1>
        <span>
          {number(data.totals.n)} priced PRs · {number(all.totals.n)} linked ·{" "}
          {number(s.facts.length)} imported
        </span>
        <div className="efficiency-actions">
          <BlackboxSettings historyConfiguration={s.configuration} />
          <EfficiencyRefresh intervalMs={60000} />
        </div>
      </header>
      <form
        id="efficiency-filters"
        action="/"
        className="efficiency-filters"
        key={JSON.stringify(filters)}
      >
        <DashboardFilters
          range={filters.window}
          activeCount={
            [
              filters.repo,
              filters.model,
              filters.workflow,
              filters.combination,
              filters.task_type,
              filters.scope,
              filters.bucket,
              filters.period,
              filters.from,
              filters.to,
              filters.success !== "merged",
              filters.basis !== "api_equivalent_usd",
              filters.cohort !== "comparable",
              filters.interval !== "week",
            ].filter(Boolean).length
          }
        >
          <div className="dashboard-filter-grid">
            <label>
              Repository
              <select
                aria-label="Repository"
                name="repo"
                defaultValue={filters.repo ?? ""}
              >
                <option value="">All repositories</option>
                {all.options.repos.map((r) => (
                  <option key={r}>{r}</option>
                ))}
              </select>
            </label>
            <label>
              Model
              <select
                aria-label="Model"
                name="model"
                defaultValue={filters.model ?? ""}
              >
                <option value="">All models</option>
                {all.options.models.map(([key, label]) => (
                  <option key={key} value={key}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Outcome
              <select
                aria-label="Outcome"
                name="success"
                defaultValue={filters.success}
              >
                <option value="merged">Merged</option>
                <option value="clean">Verified clean</option>
              </select>
            </label>
            <label>
              From
              <input type="date" name="from" defaultValue={filters.from} />
            </label>
            <label>
              To
              <input type="date" name="to" defaultValue={filters.to} />
            </label>
            <label>
              Cost
              <select
                aria-label="Cost"
                name="basis"
                defaultValue={filters.basis}
              >
                <option value="api_equivalent_usd">API-equivalent</option>
                <option value="charged_usd">Reported</option>
                <option value="marginal_usd">Marginal</option>
              </select>
            </label>
            <label>
              Model combination
              <select
                aria-label="Model combination"
                name="combination"
                defaultValue={filters.combination ?? ""}
              >
                <option value="">All model combinations</option>
                {all.options.combinations.map(([key, label]) => (
                  <option key={key} value={key}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            {!!all.options.workflows.length && (
              <label>
                Workflow
                <select
                  aria-label="Workflow"
                  name="workflow"
                  defaultValue={filters.workflow ?? ""}
                >
                  <option value="">All workflows</option>
                  {all.options.workflows.map((w) => (
                    <option key={w} value={w}>
                      {short(w)}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label>
              Task
              <select
                aria-label="Task"
                name="task_type"
                defaultValue={filters.task_type ?? ""}
              >
                <option value="">All</option>
                {[
                  "bugfix",
                  "feature",
                  "refactor",
                  "tests",
                  "migration",
                  "maintenance",
                  "mixed",
                ].map((t) => (
                  <option key={t}>{t}</option>
                ))}
              </select>
            </label>
            <label>
              Task size
              <select
                aria-label="Task size"
                name="bucket"
                defaultValue={filters.bucket ?? ""}
              >
                <option value="">All sizes</option>
                {all.buckets.map((b) => (
                  <option key={b}>{b}</option>
                ))}
              </select>
            </label>
            <label>
              Scope
              <select
                aria-label="Scope"
                name="scope"
                defaultValue={filters.scope ?? ""}
              >
                <option value="">All</option>
                {[
                  "single-behavior",
                  "component",
                  "multiple-components",
                  "multiple-systems",
                ].map((t) => (
                  <option key={t}>{t}</option>
                ))}
              </select>
            </label>
            <label>
              Cohort
              <select
                aria-label="Cohort"
                name="cohort"
                defaultValue={filters.cohort}
              >
                <option value="comparable">Priced & sized</option>
                <option value="all">All linked PRs</option>
              </select>
            </label>
            <label>
              Interval
              <select
                aria-label="Interval"
                name="interval"
                defaultValue={filters.interval}
              >
                <option value="week">Weekly</option>
                <option value="day">Daily</option>
              </select>
            </label>
            <label>
              Assessor
              <select
                aria-label="Assessor"
                name="configuration"
                defaultValue={s.configuration}
              >
                {[...new Set([s.configuration, ...s.configurations])].map(
                  (c) => (
                    <option key={c}>{c}</option>
                  ),
                )}
              </select>
            </label>
            <input type="hidden" name="timezone" value={filters.timezone} />
          </div>
          <div className="dashboard-filter-actions">
            <button type="submit">Apply</button>
            <Link href="/">Reset filters</Link>
          </div>
          {!!currentFilters.length && (
            <div className="active-filters">
              {currentFilters.map((f) => (
                <span key={f}>{f}</span>
              ))}
              <Link href="/">Clear selection ×</Link>
            </div>
          )}
        </DashboardFilters>
      </form>
      <div className="efficiency-kpis">
        {[
          ["$ / work unit ↓", dollars(data.totals.efficiency)],
          ["Compared work units", number(data.totals.work_units)],
          ["Compared PR cost", dollars(data.totals.known_cost)],
          [
            fleetLabel,
            `${all.coverage.fleet.missing_records ? "≥ " : ""}${dollars(all.coverage.fleet.known_usd)}`,
          ],
          [
            filters.success === "clean" ? "Clean rate" : "Merge rate",
            percent(all.totals.success_rate),
          ],
        ].map(([label, value]) => (
          <div
            key={label}
            title={
              label === fleetLabel
                ? "All imported token usage in the date range, including unallocated spend. ≥ indicates missing prices."
                : label === "Compared PR cost"
                  ? "Cost of the priced PR cohort used in the efficiency calculation."
                  : undefined
            }
          >
            <span>{label}</span>
            <strong>{value}</strong>
          </div>
        ))}
      </div>
      <EfficiencyTimeline
        key={filters.timeline}
        series={trend}
        spend={data.totals.spend_by_outcome}
        buckets={data.buckets.filter((b) => b !== "Unsized")}
        initialView={filters.timeline}
        success={filters.success}
        current={current}
      />
      <TaskCostComparison
        key={JSON.stringify([
          filters.view,
          filters.compare_bucket,
          filters.success_target,
          filters.min_outcomes,
          filters.comparison_metric,
          filters.compare_provider,
          filters.compare_model,
          filters.compare_effort,
          filters.compare_billing,
        ])}
        data={all.task_comparison}
        initialView={filters.view}
        initialBucket={filters.compare_bucket}
        initialTarget={filters.success_target}
        initialMinimum={filters.min_outcomes}
        initialMetric={filters.comparison_metric}
        initialSelection={{
          compare_provider: filters.compare_provider,
          compare_model: filters.compare_model,
          compare_effort: filters.compare_effort,
          compare_billing: filters.compare_billing,
        }}
      />
    </main>
  );
}
