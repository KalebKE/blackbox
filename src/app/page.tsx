import type { JSX } from "react";
import type { Metadata } from "next";
import { outputBurnState } from "@/lib/completion";
import { FilterBar } from "@/components/filter-bar";
import {
  EditsChart,
  EditsTrendChart,
  HBars,
  OutcomeChart,
  StackedChart,
  RateHeatmap,
  ModeSplitChart,
  CreationShareChart,
  CostCurveHeatmap,
  CostTrendChart,
  LocalFirstPassChart,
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

/** The live favicon: burn state measured on the OUTPUT basis (weekly
 * $ per clean delivery direction), so a cost-shaped problem is legible from
 * a background tab. Nominal inherits the layout's theme-aware pair. */
export async function generateMetadata(): Promise<Metadata> {
  let state = "no_data";
  try {
    state = outputBurnState();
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
    edits,
    editsTrend,
    editsTrendRepo,
    outcomes,
    outcomeCoverage,
    priceFirstPass,
    localFirstPass,
    creation,
    modeSplit,
    cache,
    output,
    costTrendWeeks,
    arms,
    curve,
    armsFrontier,
    coverageFrom,
    effective,
    editsOutcomeLink,
    crewGap,
    chips,
    storeTotals,
  } = pageData(window, tagParam);

  // "ALL TIME" now means "all time we could price" — it starts at the first
  // day of billable usage, because story points reach back further than token
  // telemetry does and the earlier stretch has SP but no spend.
  const windowLabel =
    window === "all" ? (coverageFrom ? `SINCE ${coverageFrom}` : "ALL TIME") : `${window} DAYS`;

  const peakDay = stacked.reduce((mx, r) => Math.max(mx, r.billable + r.cached), 0);

  // Subscription leverage per provider (list$ / effective$), pooled across
  // agents on the same provider — moves the Two Ways to Win dots from list
  // to effective price.
  const deflate: Record<string, number> = {};
  if (effective !== null) {
    const pool = new Map<string, { list: number; eff: number }>();
    for (const a of effective.agents) {
      const p = pool.get(a.provider) ?? { list: 0, eff: 0 };
      p.list += a.listUsd;
      p.eff += a.effectiveUsd;
      pool.set(a.provider, p);
    }
    for (const [prov, p] of pool) if (p.eff > 0 && p.list > 0) deflate[prov] = p.list / p.eff;
  }

  const kpis: { label: string; value: string; accent?: boolean }[] = [
    { label: "Tokens / size pt", value: summary.tokens_per_sp > 0 ? fmtTokens(summary.tokens_per_sp) : "—" },
    { label: "$ / size pt", value: summary.cost_per_sp > 0 ? fmtMoney(summary.cost_per_sp) : "—" },
    { label: "SP/Day", value: fmtSp(summary.sp_per_day) },
    { label: "Spend/Day", value: fmtMoney(summary.spend_per_day), accent: true },
    { label: "SP Delivered", value: fmtSp(summary.sp_delivered) },
    { label: "Fleet Tokens", value: fmtTokens(summary.tokens_total), accent: true },
    { label: "Fleet Spend", value: fmtMoney(summary.cost_usd), accent: true },
    { label: "Local Would-Cost", value: fmtMoney(summary.shadow_cost_usd) },
    {
      label: "1h-Write Premium",
      value:
        cache.write_1h_usd + cache.write_5m_usd > 0
          ? fmtPct(cache.write_1h_usd / (cache.write_1h_usd + cache.write_5m_usd))
          : "—",
    },
  ];

  return (
    <main>
      <FilterBar window={windowParam} tag={tagParam ?? "all"} tags={allTags} />

      {/* COST OF OUTPUT */}
      <section className="section">
        <div className="section-header">Cost of Output ({windowLabel})</div>
        <div className="kpi-grid kpi-grid-2row">
          <div className="kpi-card kpi-accent">
            <div className="kpi-label">$ / Clean Delivery</div>
            <div className="kpi-value">
              {output.cost_per_clean === null ? "—" : fmtMoney(output.cost_per_clean)}
            </div>
          </div>
          {effective !== null && (
            <div className="kpi-card kpi-accent">
              <div className="kpi-label">Effective $ / Clean</div>
              <div className="kpi-value">
                {effective.costPerClean === null ? "—" : fmtMoney(effective.costPerClean)}
              </div>
            </div>
          )}
          <div className="kpi-card">
            <div className="kpi-label">Clean Rate</div>
            <div className="kpi-value">
              {output.clean_rate === null ? "—" : fmtPct(output.clean_rate)}
            </div>
          </div>
          <div className="kpi-card kpi-accent">
            <div className="kpi-label">Rework Multiplier</div>
            <div className="kpi-value">
              {output.rework_multiplier === null ? "—" : `${output.rework_multiplier.toFixed(2)}x`}
            </div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Settled / Pending</div>
            <div className="kpi-value">
              {fmtCount(output.settled)} / {fmtCount(output.pending)}
            </div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Median Time-to-Fix</div>
            <div className="kpi-value">
              {output.median_fix_hours === null ? "—" : `${output.median_fix_hours.toFixed(1)}h`}
            </div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Shipped</div>
            <div className="kpi-value">{fmtMoney(output.shipped_usd)}</div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Waste (fix/revert)</div>
            <div className="kpi-value">{fmtMoney(output.waste_usd)}</div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Unshipped (open tail)</div>
            <div className="kpi-value">{fmtMoney(output.open_tail_usd)}</div>
          </div>
          {effective !== null && (
            <div className="kpi-card kpi-accent">
              <div className="kpi-label">Effective Spend</div>
              <div className="kpi-value">{fmtMoney(effective.spendUsd)}</div>
            </div>
          )}
          <div className="kpi-card">
            <div className="kpi-label">Deliveries/Day</div>
            <div className="kpi-value">
              {output.deliveries_per_day === null ? "—" : output.deliveries_per_day.toFixed(1)}
            </div>
          </div>
        </div>
        <div className="chart-card" style={{ marginTop: 14 }}>
          <div className="chart-label">$ per Clean Delivery, weekly</div>
          <CostTrendChart weeks={costTrendWeeks} />
        </div>
        <div className="caption">
          Clean = untouched by any fix for 7 days. Every dollar counts, failures
          included; pending deliveries wait rather than flatter the rate. Lower
          $ / clean is better.
        </div>
        {effective !== null && (
          <div className="caption">
            Effective = subscription fees prorated over the window, metered spend at list.{" "}
            {effective.agents
              .map(
                (a) =>
                  `${a.agent} on ${a.plan}: ${fmtMoney(a.effectiveUsd)} buys ${fmtMoney(a.listUsd)} of list usage${a.leverage !== null ? ` (${a.leverage}x)` : ""}`,
              )
              .join(" · ")}
            {" · catalog "}
            {effective.catalogUpdated}
          </div>
        )}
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
            If you cap spend per delivery at… → % that ships clean
          </div>
          <CostCurveHeatmap
            rows={curve.rows}
            budgets={curve.budgets}
            frontier={armsFrontier}
            coverage={curve.coverage}
            hidden={curve.hidden}
          />
          <div className="caption">
            Flat row = more budget buys nothing. Still-climbing row = keeps
            converting money into clean work. ◆ = best value. Higher score is
            better. Routing isn&apos;t random — evidence, not a verdict.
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
            Two Ways to Win — price vs first-pass correctness, by arm
          </div>
          <PriceFirstPassChart points={priceFirstPass} deflate={deflate} />
          <div className="caption">
            Up-and-left is the winner&apos;s corner. One point per (model,
            effort); dot size = evidence (local checks behind the point).
            Correctness here is the agent&apos;s own tests and builds, which is
            the only correctness signal that carries effort — the pipeline
            records none on a CI gate, so CI stays a separate cross-check in
            Outcome Anchors.{" "}
            {localFirstPass.models.length > priceFirstPass.length &&
              `${localFirstPass.models.length - priceFirstPass.length} arm(s) have a first-pass rate but too few deliveries to price, so they cannot be placed on the cost axis. `}
            {effective === null
              ? "Prices are list — you pay subscriptions, so read $ as \u201cat most.\u201d"
              : "Solid dot = what you actually pay (subscription-deflated); faint ring = list price."}
          </div>
        <div className="chart-card" style={{ marginTop: 14 }}>
          <div className="chart-label">
            Passes Its Own Checks First Try — by model and effort
          </div>
          <LocalFirstPassChart
            rows={localFirstPass.models.map((m) => ({
              model: m.model,
              effort: m.effort,
              rate: m.rate,
              passed: m.passed,
              attempts: m.attempts,
              sessions: m.sessions,
            }))}
          />
          <div className="caption">
            → higher is better. The agent&apos;s own test and build runs, scored
            before git or CI ever sees the work — so this axis owes nothing to
            either. Split by requested effort where the harness reports one;
            Claude Code reports none, so its models are one arm each.{" "}
            {localFirstPass.failuresObserved
              ? `Counted from ${localFirstPass.from?.slice(0, 10)}, when failures began being recorded.`
              : "No failure has been recorded yet, so a perfect score here is unproven rather than earned."}
            {localFirstPass.excluded > 0 &&
              ` ${localFirstPass.excluded} earlier runs excluded — the emitter could not see failures then.`}
            {localFirstPass.belowFloor > 0 &&
              ` ${localFirstPass.belowFloor} model(s) hidden below the 5-check floor.`}
            {localFirstPass.ambiguous > 0 &&
              ` ${localFirstPass.ambiguous} run(s) had two models active at once — attribution is a guess there.`}
          </div>
        </div>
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
            How the work was driven, not what it touched. Untagged spend omitted, so
            bars need not sum to Fleet Spend.
          </div>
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

      {/* SIZE & VOLUME */}
      <section className="section">
        <div className="section-header">
          Size &amp; Volume ({windowLabel}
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
          Size points = diff size (mirrored with skeleton-crew). They size work,
          not output — output is the first section.
          {window === "all" && coverageFrom && <> Coverage starts {coverageFrom}.</>}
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
          Buckets overlap — compare, don&apos;t sum. Cost = real spend; would-cost
          is what local work would have billed.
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
                1 · Edits Without Prior Read
              </span>
              <span className="card-badge" style={{ color: "#8a8a92" }}>
                claude + codex
              </span>
            </div>
            <div className="chart-sub">
              n = edits measured · codex reads are inferred from tool args, so
              its bars run low against claude&apos;s ·{" "}
              {editsOutcomeLink === null
                ? "not yet correlated with clean rate — a behavior signal, not an outcome claim"
                : `clean-rate link untested-weak (rho ${editsOutcomeLink.rho >= 0 ? "+" : ""}${editsOutcomeLink.rho} across ${editsOutcomeLink.models} models) — a behavior signal, not an outcome claim`}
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
                2 · Outcome Anchors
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
              {crewGap !== null &&
                ` · crew history hole ${crewGap.from} → ${crewGap.to}: those work items ran no gates`}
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
                3 · Ratchet Effect
              </span>
              <span className="card-badge" style={{ color: "#8a8a92" }}>
                claude only
              </span>
            </div>
            <div className="chart-sub">
              edits without prior read · dashed = agent-rules promoted
            </div>
            <div className="chart-sub" style={{ marginTop: 10, color: "#8a8a92" }}>
              by model — read as bands, not trends; what matters is whether a
              band SHIFTS after a dashed rules-promotion, not who sits lowest
            </div>
            <EditsTrendChart trends={editsTrend} />
            <div className="chart-sub" style={{ marginTop: 18, color: "#8a8a92" }}>
              by repo — where it happens; slope also moves with model mix
            </div>
            <EditsTrendChart trends={editsTrendRepo} />
            <div className="chart-sub" style={{ marginTop: 18, color: "#8a8a92" }}>
              share of touches that CREATE files — high weeks are scaffolding, not
              indiscipline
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
