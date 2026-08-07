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
  ModeSplitChart,
  CreationShareChart,
  CostCurveHeatmap,
  PriceFirstPassChart,
} from "@/components/charts";
import { startBackgroundScan } from "@/lib/ingest";
import { MODE_SPLIT_TAGS, type MetricsWindow } from "@/lib/metrics";
import { pageData } from "@/lib/page-data";
import { fmtCount, fmtMoney, fmtPct, fmtSp, fmtTokens } from "@/lib/format";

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
    editsTrendRepo,
    outcomes,
    outcomeCoverage,
    priceFirstPass,
    creation,
    modeSplit,
    cache,
    output,
    arms,
    curve,
    armsFrontier,
    coverageFrom,
    chips,
    storeTotals,
  } = pageData(window, tagParam);

  // "ALL TIME" now means "all time we could price" — it starts at the first
  // day of billable usage, because story points reach back further than token
  // telemetry does and the earlier stretch has SP but no spend.
  const windowLabel =
    window === "all" ? (coverageFrom ? `SINCE ${coverageFrom}` : "ALL TIME") : `${window} DAYS`;

  const peakDay = stacked.reduce((mx, r) => Math.max(mx, r.billable + r.cached), 0);

  const kpis: { label: string; value: string; accent?: boolean }[] = [
    { label: "Tokens / size pt", value: summary.tokens_per_sp > 0 ? fmtTokens(summary.tokens_per_sp) : "—" },
    { label: "$ / size pt", value: summary.cost_per_sp > 0 ? fmtMoney(summary.cost_per_sp) : "—" },
    { label: "SP/Day", value: fmtSp(summary.sp_per_day) },
    { label: "Spend/Day", value: fmtMoney(summary.spend_per_day), accent: true },
    { label: "SP Delivered", value: fmtSp(summary.sp_delivered) },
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
          All tokens in window ÷ story points delivered. <strong>Size points are
          diff-size buckets</strong> — files and lines changed — mirrored with
          skeleton-crew&apos;s ladder so both systems measure the same unit. They
          size work; they do not measure output. For output see Cost of Output
          below.
          {window === "all" && coverageFrom && (
            <>
              {" "}
              Starts {coverageFrom}, the first day of billable usage — git history
              reaches further back, and those deliveries have story points but no
              measurable spend to divide.
            </>
          )}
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

      {/* COST OF OUTPUT */}
      <section className="section">
        <div className="section-header">Cost of Output ({windowLabel})</div>
        <div className="kpi-grid">
          <div className="kpi-card kpi-accent">
            <div className="kpi-label">$ / Clean Delivery</div>
            <div className="kpi-value">
              {output.cost_per_clean === null ? "—" : fmtMoney(output.cost_per_clean)}
            </div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Clean Rate</div>
            <div className="kpi-value">
              {output.clean_rate === null ? "—" : fmtPct(output.clean_rate)}
            </div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Settled / Pending</div>
            <div className="kpi-value">
              {fmtCount(output.settled)} / {fmtCount(output.pending)}
            </div>
          </div>
          <div className="kpi-card kpi-accent">
            <div className="kpi-label">Rework Multiplier</div>
            <div className="kpi-value">
              {output.rework_multiplier === null ? "—" : `${output.rework_multiplier.toFixed(2)}x`}
            </div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Waste (fix/revert)</div>
            <div className="kpi-value">{fmtMoney(output.waste_usd)}</div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Unshipped (open tail)</div>
            <div className="kpi-value">{fmtMoney(output.open_tail_usd)}</div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Shipped</div>
            <div className="kpi-value">{fmtMoney(output.shipped_usd)}</div>
          </div>
        </div>
        <div className="caption">
          A delivery is CLEAN when no fix or revert touched its files within 7 days.
          Every dollar in the window is the numerator — spend on abandoned attempts
          and reworked deliveries is included, not averaged away. Deliveries younger
          than 7 days are PENDING: the verifier has not finished looking, so they are
          left out of the rate rather than assumed clean. Waste + unshipped + shipped
          = {fmtMoney(output.spend_usd)}, the window&apos;s real spend.
        </div>
      </section>

      {/* MODEL × EFFORT PERFORMANCE */}
      <section className="section">
        <div className="section-header">Which Arm Earns Its Rate ({windowLabel})</div>
        <div className="chart-card">
          <div className="legend">
            <span>
              <span className="legend-swatch" style={{ background: "#34d399" }} />
              on the frontier
            </span>
            <span>
              <span className="legend-swatch" style={{ background: "#60a5fa" }} />
              dominated
            </span>
          </div>
          <div className="chart-label">
            Share of deliveries arriving CLEAN at budget ≤ $b
          </div>
          <CostCurveHeatmap
            rows={curve.rows}
            budgets={curve.budgets}
            frontier={armsFrontier}
            coverage={curve.coverage}
            hidden={curve.hidden}
          />
          <div className="caption">
            Read a row left to right: it is this arm&apos;s cost curve. A row that
            stops changing has flatlined — more budget buys nothing; a row still
            climbing keeps converting budget into clean work. Two arms with the
            same $/clean can differ completely here. AUC is the area under the
            curve up to the ${curve.cap} cap (p95 of per-delivery cost — our
            choice, documented in completion.ts; SWE-Effi leaves it open).
            ◆ marks the convex-hull frontier: arms no mixture of others beats
            on BOTH price and cleanliness.
            <strong> Observational, not an experiment:</strong> you choose which arm
            gets which task, so repo mix and calendar era move with the arm. Read
            these as evidence to explain, not a ranking to act on.
          </div>
        </div>
        <div className="chart-card" style={{ marginTop: 14 }}>
          <div className="legend">
            <span>
              <span className="legend-swatch" style={{ background: "#d97757" }} />
              anthropic
            </span>
            <span>
              <span className="legend-swatch" style={{ background: "#60a5fa" }} />
              openai
            </span>
          </div>
          <div className="chart-label">
            Two Ways to Win — price vs first-pass correctness
          </div>
          <PriceFirstPassChart points={priceFirstPass} />
          <div className="caption">
            The axes come from different verifiers on purpose: cost per surviving
            commit (git + telemetry, list-priced) against CI first-pass rate
            (crew gates) — one model per point, both sample sizes printed.
            Cheap arms win the left edge partly by iterating through CI: an
            OpenAI CI n many times larger than its review n is the bounce loop
            made visible, and each bounce is a cheap surviving commit. The
            dashed whiskers are the chart declining to state effective cost:
            BOTH families are subscription-billed, so every list-$ position is
            an upper bound until fees land in config.
          </div>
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
              <th>Local Would-Cost</th>
              <th>SP</th>
              <th>Tokens/SP</th>
              <th>$/SP</th>
              <th>Cache Hit</th>
            </tr>
          </thead>
          <tbody>
            {tags.length === 0 && (
              <tr className="muted-row">
                <td colSpan={8}>no data in window</td>
              </tr>
            )}
            {tags.map((t) => (
              <tr key={t.key}>
                <td>{t.key}</td>
                <td>{fmtTokens(t.tokens)}</td>
                <td>{fmtMoney(t.cost_usd)}</td>
                <td className={t.shadow_usd > 0 ? "" : "muted-row"}>
                  {t.shadow_usd > 0 ? fmtMoney(t.shadow_usd) : "—"}
                </td>
                <td>{fmtSp(t.sp)}</td>
                <td>{t.sp > 0 && t.tokens > 0 ? fmtTokens(t.tokens / t.sp) : "—"}</td>
                <td>{t.sp > 0 && t.cost_usd > 0 ? fmtMoney(t.cost_usd / t.sp) : "—"}</td>
                <td className={t.cache_hit_ratio >= 0.005 ? "cache-hit" : "cache-zero"}>
                  {fmtPct(t.cache_hit_ratio)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="caption">
          Buckets overlap — compare them, don&apos;t sum the column. Cost is REAL
          spend; local-model work is priced separately as would-cost.
        </div>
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
              fmt={(v) => `${fmtSp(v)} SP`}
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
              <th>Local Would-Cost</th>
              <th>SP</th>
              <th>Cache Hit</th>
            </tr>
          </thead>
          <tbody>
            {models.length === 0 && (
              <tr className="muted-row">
                <td colSpan={6}>no data in window</td>
              </tr>
            )}
            {models.map((m) => (
              <tr key={m.key}>
                <td>{m.key}</td>
                <td>{fmtTokens(m.tokens)}</td>
                <td>{fmtMoney(m.cost_usd)}</td>
                <td className={m.shadow_usd > 0 ? "" : "muted-row"}>
                  {m.shadow_usd > 0 ? fmtMoney(m.shadow_usd) : "—"}
                </td>
                <td>{fmtSp(m.sp)}</td>
                <td className={m.cache_hit_ratio >= 0.005 ? "cache-hit" : "cache-zero"}>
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

      {/* CACHE ECONOMICS */}
      <section className="section">
        <div className="section-header">Cache Economics ({windowLabel})</div>
        <div className="kpi-grid">
          <div className="kpi-card">
            <div className="kpi-label">Writes (5-min TTL)</div>
            <div className="kpi-value">{fmtMoney(cache.write_5m_usd)}</div>
          </div>
          <div className="kpi-card kpi-accent">
            <div className="kpi-label">Writes (1-hour TTL)</div>
            <div className="kpi-value">{fmtMoney(cache.write_1h_usd)}</div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Reads</div>
            <div className="kpi-value">{fmtMoney(cache.read_usd)}</div>
          </div>
          <div className="kpi-card kpi-accent">
            <div className="kpi-label">Net Saved vs Fresh Input</div>
            <div className="kpi-value">{fmtMoney(cache.saved_usd)}</div>
          </div>
        </div>
        <div className="caption">
          The hit ratio above is ~99% by construction and never moves; this is the
          number that does. 1-hour writes bill about 1.6× the 5-minute rate, so
          session churn shows up as write spend climbing against flat savings.
          Net saved = what reads would have cost as fresh input, minus what they cost.
        </div>
      </section>

      {/* SPEND BY MODE */}
      <section className="section">
        <div className="section-header">Spend by Mode ({windowLabel})</div>
        <div className="chart-card">
          <div className="legend">
            {MODE_SPLIT_TAGS.map((m) => (
              <span key={m}>
                <span
                  className="legend-swatch"
                  style={{
                    background: {
                      interactive: "#60a5fa",
                      oversight: "#a78bfa",
                      "skeleton-crew": "#f59e0b",
                      push: "#34d399",
                    }[m],
                  }}
                />
                {m}
              </span>
            ))}
          </div>
          <ModeSplitChart rows={modeSplit} modes={MODE_SPLIT_TAGS} />
          <div className="caption">
            How the work was driven, not what it touched — separates &ldquo;I ran more
            pipelines&rdquo; from &ldquo;my sessions got more expensive.&rdquo; Untagged
            spend is omitted rather than guessed at, so bars need not sum to Fleet Spend.
          </div>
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
                codex + local + claude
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
            <div className="chart-sub">
              n = edits measured · codex reads are inferred from tool args, so
              its bars run low against claude&apos;s
            </div>
            <EditsChart
              rows={edits.slice(0, 10).map((e) => ({
                label: e.source === "codex" ? `${e.model} (codex)` : e.model,
                v: e.pct,
                n: e.n,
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
            <div className="chart-sub">
              {outcomeCoverage.total > 0
                ? `${outcomeCoverage.attributed} of ${outcomeCoverage.total} work items attributable to a model`
                : "no crew work items in window"}
              {" · "}rework = failed gates ÷ gates run
            </div>
            <OutcomeChart
              rows={outcomes.map((o) => ({
                label: o.model,
                review: o.review_pass_rate,
                ci: o.ci_pass_rate,
                rework: o.rework_rate,
                n: o.n,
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
              edits without prior read · dashed = agent-rules promoted
            </div>
            <div className="chart-sub" style={{ marginTop: 10, color: "#8a8a92" }}>
              by model — the confound-free cut. read as bands, not trends: a single
              model swings ~20 points week to week, wider than the gap between models.
              top 6 by edit volume; weeks under 20 edits are unmeasured and omitted.
            </div>
            <EditsTrendChart trends={editsTrend} />
            <div className="chart-sub" style={{ marginTop: 18, color: "#8a8a92" }}>
              by repo — answers <em>where</em>, but each line also moves with that
              week&apos;s model mix, so its slope is not behavior on its own.
              &ldquo;(no repo)&rdquo; carries sessions that touched no tracked repo.
            </div>
            <EditsTrendChart trends={editsTrendRepo} />
            <div className="chart-sub" style={{ marginTop: 18, color: "#8a8a92" }}>
              file creations as a share of all touches — the companion line. New
              files cannot be read first, so they are excluded from the rates above;
              a ratchet move that tracks this line is a change of activity, not of
              discipline.
            </div>
            <CreationShareChart weeks={creation} />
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
          {fmtCount(storeTotals.usage_events)} usage events ·{" "}
            {fmtCount(storeTotals.work_units)} work units
        </div>
      </section>
    </main>
  );
}
