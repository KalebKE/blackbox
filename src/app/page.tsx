import type { JSX } from "react";
import type { Metadata } from "next";
import { burnState } from "@/lib/metrics";
import { FilterBar } from "@/components/filter-bar";
import {
  EditsChart,
  EditsTrendChart,
  IntensityBars,
  HBars,
  HeroChart,
  OutcomeChart,
  StackedChart,
  RateHeatmap,
} from "@/components/charts";
import { startBackgroundScan } from "@/lib/ingest";
import { type MetricsWindow } from "@/lib/metrics";
import { pageData } from "@/lib/page-data";
import { fmtMoney, fmtPct, fmtTokens } from "@/lib/format";

export const dynamic = "force-dynamic";

interface SearchParams {
  window?: string;
  tag?: string;
}

/** The live favicon: the peak bar carries the measured burn state, so a
 * budget-shaped problem is legible from a background tab. Nominal inherits
 * the layout's theme-aware pair. */
export async function generateMetadata(): Promise<Metadata> {
  let state = "no_data";
  try {
    state = burnState();
  } catch {
    // no store yet — keep the default icon
    return {};
  }
  if (state === "nominal") return {};
  return {
    icons: {
      icon: [{ url: `/icons/ledger-${state.replace("_", "-")}.svg` }],
      apple: "/icons/apple-touch-icon.svg",
    },
  };
}

export default async function EfficiencyPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}): Promise<JSX.Element> {
  const params = await searchParams;
  const windowParam = ["7", "14", "30", "all"].includes(params.window ?? "")
    ? (params.window as string)
    : "30";
  const tagParam = params.tag && params.tag !== "all" ? params.tag : null;
  const window: MetricsWindow = windowParam === "all" ? "all" : parseInt(windowParam, 10);
  const windowLabel = window === "all" ? "ALL TIME" : `${window} DAYS`;

  // Non-blocking: a stale store kicks a scan child and the page renders
  // as-of-last-scan immediately; the next load serves the fresh pass.
  startBackgroundScan();

  const {
    summary,
    daily,
    stacked,
    tags,
    models,
    allTags,
    rework,
    health,
    intensity,
    edits,
    editsTrend,
    outcomes,
    chips,
    storeTotals,
  } = pageData(window, tagParam);

  const peakDay = stacked.reduce((mx, r) => Math.max(mx, r.billable + r.cached), 0);

  const kpis: { label: string; value: string; accent?: boolean }[] = [
    { label: "Tokens/SP", value: summary.tokens_per_sp > 0 ? fmtTokens(summary.tokens_per_sp) : "—" },
    { label: "$/SP", value: summary.cost_per_sp > 0 ? fmtMoney(summary.cost_per_sp) : "—", accent: true },
    { label: "SP/Day", value: summary.sp_per_day.toFixed(2) },
    { label: "Spend/Day", value: fmtMoney(summary.spend_per_day), accent: true },
    { label: "SP Delivered", value: summary.sp_delivered.toFixed(2) },
    { label: "Fleet Tokens", value: fmtTokens(summary.tokens_total), accent: true },
    { label: "Fleet Spend", value: fmtMoney(summary.cost_usd), accent: true },
    { label: "Local Would-Cost", value: fmtMoney(summary.shadow_cost_usd) },
    { label: "Cache Hit Ratio", value: fmtPct(summary.cache_hit_ratio) },
  ];

  return (
    <main>
      <FilterBar window={windowParam} tag={tagParam ?? "all"} tags={allTags} />

      {/* FLEET EFFICIENCY */}
      <section className="section">
        <div className="section-header">
          Fleet Efficiency — Tokens per Story Point ({windowLabel}
          {tagParam ? ` · TAG: ${tagParam.toUpperCase()}` : ""})
        </div>
        <div className="kpi-grid">
          {kpis.map((k) => (
            <div key={k.label} className={`kpi-card${k.accent ? " kpi-accent" : ""}`}>
              <div className="kpi-label">{k.label}</div>
              <div className="kpi-value">{k.value}</div>
            </div>
          ))}
        </div>
        <div className="caption" style={{ marginBottom: 14 }}>
          All tokens in window ÷ story points delivered.
        </div>
        <div className="chart-card">
          <div className="legend">
            <span>
              <span className="legend-swatch" style={{ background: "#8b5cf6" }} />
              Tokens/SP (trailing 7d)
            </span>
            <span>
              <span className="legend-swatch" style={{ background: "#3b82f6" }} />
              $/SP (trailing 7d)
            </span>
          </div>
          <div className="chart-label">Efficiency Trend</div>
          <HeroChart rows={daily} />
        </div>
      </section>

      {/* DELIVERY HEALTH */}
      <section className="section">
        <div className="section-header">Delivery Health ({windowLabel})</div>
        <div className="kpi-grid">
          <div className="kpi-card">
            <div className="kpi-label">Deliveries</div>
            <div className="kpi-value">{health.deliveries}</div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Deliveries/Day</div>
            <div className="kpi-value">{health.deliveries_per_day.toFixed(1)}</div>
          </div>
          <div className="kpi-card kpi-accent">
            <div className="kpi-label">Change Failure Rate</div>
            <div className="kpi-value">{fmtPct(health.change_failure_rate)}</div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Median Time-to-Fix</div>
            <div className="kpi-value">
              {health.median_time_to_fix_hours === null
                ? "—"
                : `${health.median_time_to_fix_hours.toFixed(1)}h`}
            </div>
          </div>
          <div className="kpi-card kpi-accent">
            <div className="kpi-label">Waste (SP)</div>
            <div className="kpi-value">{fmtPct(health.waste_sp_share)}</div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Waste (Tokens)</div>
            <div className="kpi-value">{fmtPct(health.waste_token_share)}</div>
          </div>
          <div className="kpi-card kpi-accent">
            <div className="kpi-label">$/Delivery</div>
            <div className="kpi-value">
              {health.cost_per_delivery === null ? "—" : fmtMoney(health.cost_per_delivery)}
            </div>
          </div>
        </div>
        <div className="caption">
          Failure = reworked within 7 days (stricter than DORA&apos;s incident definition — track
          the trend). Waste = fix/revert deliveries&apos; share.
        </div>
      </section>

      {/* PER TAG */}
      <section className="section">
        <div className="section-header">Per Tag ({windowLabel})</div>
        <table className="data-table">
          <thead>
            <tr>
              <th>Tag</th>
              <th>Tokens</th>
              <th>Cost</th>
              <th>SP</th>
              <th>Tokens/SP</th>
              <th>$/SP</th>
              <th>Cache Hit</th>
            </tr>
          </thead>
          <tbody>
            {tags.length === 0 && (
              <tr className="muted-row">
                <td colSpan={7}>no data in window</td>
              </tr>
            )}
            {tags.map((t) => (
              <tr key={t.key}>
                <td>{t.key}</td>
                <td>{fmtTokens(t.tokens)}</td>
                <td>{fmtMoney(t.cost_usd)}</td>
                <td>{Math.round(t.sp)}</td>
                <td>{t.sp > 0 && t.tokens > 0 ? fmtTokens(t.tokens / t.sp) : "—"}</td>
                <td>{t.sp > 0 && t.cost_usd > 0 ? fmtMoney(t.cost_usd / t.sp) : "—"}</td>
                <td className={t.cache_hit_ratio > 0 ? "cache-hit" : "cache-zero"}>
                  {fmtPct(t.cache_hit_ratio)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="caption">Buckets overlap — compare them, don&apos;t sum the column.</div>
        <div className="chart-grid">
          <div className="chart-card">
            <div className="chart-label">Cost by Tag</div>
            <HBars
              items={tags.map((t) => ({ label: t.key, value: t.cost_usd }))}
              color="#8b5cf6"
              fmt={fmtMoney}
            />
          </div>
          <div className="chart-card">
            <div className="chart-label">Story Points Delivered by Tag</div>
            <HBars
              items={tags.map((t) => ({ label: t.key, value: t.sp }))}
              color="#3b82f6"
              fmt={(v) => `${v.toFixed(0)} SP`}
            />
          </div>
        </div>
      </section>

      {/* PER MODEL */}
      <section className="section">
        <div className="section-header">Per Model ({windowLabel})</div>
        <table className="data-table">
          <thead>
            <tr>
              <th>Model</th>
              <th>Tokens</th>
              <th>Cost</th>
              <th>SP</th>
              <th>Cache Hit</th>
            </tr>
          </thead>
          <tbody>
            {models.length === 0 && (
              <tr className="muted-row">
                <td colSpan={5}>no data in window</td>
              </tr>
            )}
            {models.map((m) => (
              <tr key={m.key}>
                <td>{m.key}</td>
                <td>{fmtTokens(m.tokens)}</td>
                <td>{fmtMoney(m.cost_usd)}</td>
                <td>{Math.round(m.sp)}</td>
                <td className={m.cache_hit_ratio > 0 ? "cache-hit" : "cache-zero"}>
                  {fmtPct(m.cache_hit_ratio)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="chart-grid">
          <div className="chart-card">
            <div className="chart-label">Cost by Model</div>
            <HBars
              items={models.map((m) => ({ label: m.key, value: m.cost_usd }))}
              color="#8b5cf6"
              fmt={fmtMoney}
            />
          </div>
          <div className="chart-card">
            <div className="chart-label">$ per Story Point by Model</div>
            <HBars
              items={models
                .filter((m) => m.cost_per_sp != null)
                .sort((a, b) => (b.cost_per_sp ?? 0) - (a.cost_per_sp ?? 0))
                .map((m) => ({ label: m.key, value: m.cost_per_sp ?? 0 }))}
              color="#f59e0b"
              fmt={(v) => `${fmtMoney(v)} / SP`}
            />
          </div>
        </div>
      </section>

      {/* TOKEN VOLUME */}
      <section className="section">
        <div className="section-header">Token Volume — Billable vs Cached (14 Days)</div>
        <div className="chart-card">
          <div className="legend">
            <span>
              <span className="legend-swatch" style={{ background: "#8b5cf6" }} />
              Billable
            </span>
            <span>
              <span className="legend-swatch" style={{ background: "#34d399" }} />
              Cached
            </span>
          </div>
          <StackedChart rows={stacked} />
          <div className="caption">Peak {fmtTokens(peakDay)} tok/day.</div>
        </div>
      </section>

      {/* MODEL × COMPLEXITY — REWORK-FREE RATE */}
      <section className="section">
        <div className="section-header">Model × Complexity — Rework-Free Rate ({windowLabel})</div>
        <div className="section-note">
          Cell = share of deliveries not reworked (a fix/revert touching the same files within 7
          days). n&lt;5 greyed.
        </div>
        <div className="chart-grid">
          <div className="chart-card">
            <div className="chart-label">By Size (story points)</div>
            <RateHeatmap
              cols={rework.bySize.cols}
              rows={rework.bySize.rows}
              emptyNote="no attributed deliveries in window"
            />
          </div>
          <div className="chart-card">
            <div className="chart-label">By Task Type (conventional commits)</div>
            <RateHeatmap
              cols={rework.byType.cols}
              rows={rework.byType.rows}
              emptyNote="no attributed deliveries in window"
            />
          </div>
          <div className="chart-card">
            <div className="chart-label">By Dispersion (directories touched)</div>
            <RateHeatmap
              cols={rework.byDispersion.cols}
              rows={rework.byDispersion.rows}
              emptyNote="no attributed deliveries in window"
            />
          </div>
          <div className="chart-card">
            <div className="chart-label">By Language (dominant stack of the diff)</div>
            <RateHeatmap
              cols={rework.byLanguage.cols}
              rows={rework.byLanguage.rows}
              emptyNote="no attributed deliveries in window"
            />
          </div>
        </div>
      </section>

      {/* MODEL HEALTH SIGNALS */}
      <section className="section">
        <div className="section-header">Model Health Signals</div>
        <div className="signal-grid">
          <div className="chart-card">
            <div className="card-head">
              <span className="chart-label" style={{ marginBottom: 0 }}>
                1 · Reasoning Intensity
              </span>
              <span className="card-badge" style={{ color: "#8a8a92" }}>
                codex + claude
              </span>
            </div>
            <div className="chart-sub">
              reasoning tokens ÷ output · solid = measured · hollow = estimated
            </div>
            <IntensityBars rows={intensity.filter((r) => r.n >= 20)} />
          </div>

          <div className="chart-card">
            <div className="card-head">
              <span className="chart-label" style={{ marginBottom: 0 }}>
                2 · Edits Without Prior Read
              </span>
              <span className="card-badge" style={{ color: "#8a8a92" }}>
                claude + codex
              </span>
            </div>
            <EditsChart
              rows={edits.slice(0, 10).map((e) => ({
                label: e.source === "codex" ? `${e.model} (codex)` : e.model,
                v: e.pct,
              }))}
            />
          </div>

          <div className="chart-card">
            <div className="card-head">
              <span className="chart-label" style={{ marginBottom: 0 }}>
                3 · Outcome Anchors
              </span>
              <span className="card-badge" style={{ color: "#8a8a92" }}>
                crew
              </span>
            </div>
            <OutcomeChart
              rows={outcomes.map((o) => ({
                label: o.model,
                review: o.review_pass_rate,
                ci: o.ci_pass_rate,
                rework: o.rework,
              }))}
            />
          </div>

          <div className="chart-card" style={{ gridColumn: "1 / -1" }}>
            <div className="card-head">
              <span className="chart-label" style={{ marginBottom: 0 }}>
                4 · Ratchet Effect
              </span>
              <span className="card-badge" style={{ color: "#8a8a92" }}>
                claude only
              </span>
            </div>
            <div className="chart-sub">
              edits without prior read, weekly by repo · dashed = agent-rules promoted
            </div>
            <EditsTrendChart trends={editsTrend} />
          </div>
        </div>

      </section>

      {/* SOURCE COVERAGE */}
      <section className="section" style={{ borderBottom: "none" }}>
        <div className="section-header">Source Coverage</div>
        <div className="chip-row">
          {chips.map((c) => (
            <span key={c.source} className={`chip${c.last_scan_at ? "" : " chip-stale"}`}>
              {c.source} · {c.items} ·{" "}
              {c.last_scan_at ? c.last_scan_at.slice(0, 16).replace("T", " ") + " UTC" : "never"}
            </span>
          ))}
        </div>
        <div className="caption">
          {storeTotals.usage_events} usage events · {storeTotals.work_units} work units
        </div>
      </section>
    </main>
  );
}
