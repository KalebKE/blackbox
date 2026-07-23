import type { JSX } from "react";
import { FilterBar } from "@/components/filter-bar";
import {
  ComplexityHeatmap,
  EditsChart,
  HBars,
  HeroChart,
  OutcomeChart,
  ReasoningHeatmap,
  StackedChart,
  ThinkingScatter,
  CoverageMatrixChart,
} from "@/components/charts";
import { ensureFresh } from "@/lib/ingest";
import {
  byModel,
  bySource,
  byTag,
  coverage,
  dailySeries,
  distinctTags,
  fleetSummary,
  totals,
  type MetricsWindow,
} from "@/lib/metrics";
import {
  coverageMatrix,
  editsRows,
  outcomeRows,
  reasoningByEffort,
  thinkingPoints,
} from "@/lib/discipline";
import { modelComplexityMatrix } from "@/lib/crew-queries";
import { fmtMoney, fmtPct, fmtTokens } from "@/lib/format";

export const dynamic = "force-dynamic";

interface SearchParams {
  window?: string;
  tag?: string;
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
  const windowDays = window === "all" ? 3650 : window;
  const windowLabel = window === "all" ? "ALL TIME" : `${window} DAYS`;

  await ensureFresh();

  const summary = fleetSummary(window, tagParam);
  const daily = dailySeries(window, tagParam);
  const stacked = dailySeries(14, tagParam).slice(-14);
  const tags = byTag(window);
  const sources = bySource(window);
  const models = byModel(window);
  const allTags = distinctTags();
  const matrix = modelComplexityMatrix(windowDays);
  const reasoning = reasoningByEffort(window);
  const thinking = thinkingPoints(window);
  const edits = editsRows(window);
  const outcomes = outcomeRows(windowDays);
  const signalCoverage = coverageMatrix();
  const chips = coverage();
  const storeTotals = totals();

  const peakDay = stacked.reduce((mx, r) => Math.max(mx, r.billable + r.cached), 0);

  const kpis: { label: string; value: string; accent?: boolean }[] = [
    { label: "Tokens/SP", value: summary.tokens_per_sp > 0 ? fmtTokens(summary.tokens_per_sp) : "—" },
    { label: "$/SP", value: summary.cost_per_sp > 0 ? fmtMoney(summary.cost_per_sp) : "—", accent: true },
    { label: "SP/Day", value: summary.sp_per_day.toFixed(2) },
    { label: "Spend/Day", value: fmtMoney(summary.spend_per_day), accent: true },
    { label: "SP Delivered", value: summary.sp_delivered.toFixed(2) },
    { label: "Fleet Tokens", value: fmtTokens(summary.tokens_total), accent: true },
    { label: "Fleet Spend", value: fmtMoney(summary.cost_usd), accent: true },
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
          Waste-inclusive fleet lens: ALL tokens in the window ÷ story points delivered — retries,
          dead ends, and oversight all count as cost of delivery.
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
        <div className="caption">
          Every tag is a two-sided bucket: mode tags (interactive / skeleton-crew / oversight) and
          repo tags each sum whatever usage AND deliveries carry them. Buckets overlap by design —
          compare buckets, don&apos;t sum the column. The tag filter above scopes the KPIs and trend.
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
              fmt={(v) => `${v.toFixed(0)} SP`}
            />
          </div>
        </div>
      </section>

      {/* PER SOURCE */}
      <section className="section">
        <div className="section-header">Per Source ({windowLabel})</div>
        <table className="data-table">
          <thead>
            <tr>
              <th>Source</th>
              <th>Tokens</th>
              <th>Cost</th>
              <th>SP</th>
              <th>Cache Hit</th>
            </tr>
          </thead>
          <tbody>
            {sources.length === 0 && (
              <tr className="muted-row">
                <td colSpan={5}>no data in window</td>
              </tr>
            )}
            {sources.map((s) => (
              <tr key={s.key}>
                <td>{s.key}</td>
                <td>{fmtTokens(s.tokens)}</td>
                <td>{fmtMoney(s.cost_usd)}</td>
                <td>{Math.round(s.sp)}</td>
                <td className={s.cache_hit_ratio > 0 ? "cache-hit" : "cache-zero"}>
                  {fmtPct(s.cache_hit_ratio)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="caption">
          Git history is the sole delivery record: every first-parent commit on a repo&apos;s
          default branch is a work unit (source <span style={{ color: "#c9c9d0" }}>git</span>),
          pointed by `**N SP**` markers or the diff-size heuristic — regardless of whether claude,
          codex, or the crew produced it. Harness/pipeline sources show their tokens; SP lands
          under git and the per-repo tags.
        </div>
        <div className="chart-card" style={{ marginTop: 18 }}>
          <div className="chart-label">Cache Hit Ratio by Harness</div>
          <HBars
            items={sources
              // Cache behavior belongs to token-burning harnesses only:
              // skeleton-crew is a composite of the models' traffic, and
              // SP-only sources (git) burn no tokens at all.
              .filter((s) => s.key !== "skeleton-crew" && s.tokens > 0)
              .map((s) => ({ label: s.key, value: s.cache_hit_ratio * 100 }))}
            color="#34d399"
            fmt={(v) => `${Math.round(v)}%`}
            max={100}
          />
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
            <div className="chart-sub">
              Effective spend per delivered story point — cheaper-per-SP models pull the fleet
              average down.
            </div>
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
          <div className="caption">
            Green = prompt-cache reads (served from cache at ~0.1× price). Peak{" "}
            {fmtTokens(peakDay)} tok/day.
          </div>
        </div>
      </section>

      {/* MODEL × COMPLEXITY */}
      <section className="section">
        <div className="section-header">Model × Complexity Success Rate</div>
        <div className="warn-banner">
          ⚠ Not yet tune-ready. Cells below n=5 are greyed as low-sample noise.
        </div>
        <div className="section-note">
          Rows: every model that ran implementing in the window. Cols: complexity bucketed by story
          points. Cell = success rate with sample size n; success = outcome merged; operator-shaped
          endings (human_required, watch kills, non-pipeline runs) are excluded rather than counted
          as failures.
        </div>
        <div className="chart-card">
          <div className="card-head">
            <span className="chart-label" style={{ marginBottom: 0 }}>
              Post-fix · since {matrix.since_iso.slice(0, 16).replace("T", " ")} UTC
            </span>
            <div className="legend" style={{ marginBottom: 0 }}>
              <span>
                <span className="legend-swatch" style={{ background: "rgba(52,211,153,0.55)" }} />
                ≥75%
              </span>
              <span>
                <span className="legend-swatch" style={{ background: "rgba(245,158,11,0.4)" }} />
                55–74%
              </span>
              <span>
                <span className="legend-swatch" style={{ background: "rgba(248,113,113,0.4)" }} />
                &lt;55%
              </span>
              <span>
                <span
                  className="legend-swatch"
                  style={{ background: "#111114", border: "1px solid #1c1c20" }}
                />
                n&lt;5
              </span>
            </div>
          </div>
          <div style={{ marginTop: 12 }}>
            <ComplexityHeatmap matrix={matrix} />
          </div>
        </div>
      </section>

      {/* MODEL HEALTH SIGNALS */}
      <section className="section">
        <div className="section-header">Model Health Signals</div>
        <div className="section-copy">
          Hard telemetry only — each signal is a fact about the session contract, not a vocabulary
          guess. Three rules keep them honest: read every model against its own trailing baseline
          (drift alarms, not fixed cross-model bars), condition on requested effort (low reasoning
          at xhigh is a refusal; low reasoning at low is nothing), and state which signal each
          rating rests on per source — coverage differs by harness.
        </div>
        <div className="section-note">
          Outcome anchors (bottom right) are ground truth: a process metric earns its place on this
          page only if it correlates with review/CI pass rate in your data.
        </div>

        <div className="signal-grid">
          <div className="chart-card">
            <div className="card-head">
              <span className="chart-label" style={{ marginBottom: 0 }}>
                1 · Reasoning Token Share × Effort
              </span>
              <span className="card-badge" style={{ color: "#34d399" }}>
                Codex · unfakeable
              </span>
            </div>
            <div className="chart-sub">
              delivered ÷ (delivered + output), bucketed by requested effort. Healthy models climb
              left→right; flat-near-zero at high effort is a refusal. Claude can&apos;t appear here
              (thinking folds into output tokens).
            </div>
            <ReasoningHeatmap data={reasoning} />
          </div>

          <div className="chart-card">
            <div className="card-head">
              <span className="chart-label" style={{ marginBottom: 0 }}>
                2 · Thinking Depth vs Turn Ratio
              </span>
              <span className="card-badge" style={{ color: "#8b5cf6" }}>
                Claude · ground truth
              </span>
            </div>
            <div className="chart-sub">
              Thinking blocks are transcript truth, not a proxy. Depth is the signal (thresholds
              from claude-code#42796, r=0.971). Newer harness versions redact thinking text —
              models listed below the chart report presence only.
            </div>
            <ThinkingScatter points={thinking} />
            {thinking.some((p) => p.redacted) && (
              <div className="caption">
                presence-only (text redacted):{" "}
                {thinking
                  .filter((p) => p.redacted)
                  .map((p) => `${p.model.replace(/^claude-/, "")} ${(p.ratio * 100).toFixed(0)}%`)
                  .join(" · ")}
              </div>
            )}
          </div>

          <div className="chart-card">
            <div className="card-head">
              <span className="chart-label" style={{ marginBottom: 0 }}>
                3 · Edits Without Prior Read
              </span>
              <span className="card-badge" style={{ color: "#8a8a92" }}>
                Both harnesses
              </span>
            </div>
            <div className="chart-sub">
              Sequence fact, computable for Claude (tool_use) and codex (function_call,
              approximate). The documented 6%→34% swing makes it a strong &ldquo;guessing from
              memory&rdquo; detector.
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
                4 · Outcome Anchors
              </span>
              <span className="card-badge" style={{ color: "#34d399" }}>
                Calibration target
              </span>
            </div>
            <div className="chart-sub">
              Review pass, CI pass, rework per model (crew runs). Everything above must correlate
              with these to stay on the page.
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
        </div>

        <div className="chart-card" style={{ marginTop: 16 }}>
          <div className="chart-label">Signal Coverage by Source</div>
          <div className="chart-sub">
            A rating that doesn&apos;t say which signal it rests on will mislead. Codex reports
            token share + effort compliance but encrypts thinking text; Claude exposes thinking
            presence (depth only for clear-text-era transcripts) but hides the token split; litellm
            gives neither until its logger reports reasoning.
          </div>
          <CoverageMatrixChart entries={signalCoverage} />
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
          {storeTotals.usage_events} usage events · {storeTotals.work_units} work units in the
          canonical store. Chips show each adapter&apos;s tracked items and last scan time. Data
          refreshes on load when older than 2 minutes.
        </div>
      </section>
    </main>
  );
}
