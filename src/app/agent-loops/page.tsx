import type { JSX } from "react";
import type { Metadata } from "next";
import { agentLoopDashboardData } from "@/lib/agent-loop/dashboard";
import type { EvidenceFilters } from "@/lib/agent-loop/evidence";
import { fmtCount, fmtMoney, fmtPct, fmtTokens } from "@/lib/format";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Agent loops — blackbox",
  description: "Cost-controlled routing evidence and agent-loop telemetry health.",
};

interface SearchParams {
  window?: string;
  repo?: string;
  task_type?: string;
  loop?: string;
  stage?: string;
  provider?: string;
  model?: string;
  runtime?: string;
  transport?: string;
}

function optional(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function money(value: number | null): string {
  return value === null ? "—" : fmtMoney(value);
}

function rate(value: number | null, numerator: number, denominator: number): string {
  return value === null ? "—" : `${fmtPct(value)} (${numerator}/${denominator})`;
}

function duration(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  if (ms < 3_600_000) return `${(ms / 60_000).toFixed(1)}m`;
  return `${(ms / 3_600_000).toFixed(1)}h`;
}

function value(value: unknown): string {
  if (value === null || value === undefined) return "—";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

function FrontierMark({ active }: { active: boolean }): JSX.Element {
  return (
    <span className={active ? "frontier-mark" : "frontier-mark frontier-off"}>
      {active ? "◆ frontier" : "dominated / learning"}
    </span>
  );
}

export default async function AgentLoopsPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}): Promise<JSX.Element> {
  const params = await searchParams;
  const windowParam = ["7", "14", "30", "all"].includes(params.window ?? "")
    ? (params.window as string)
    : "30";
  const filters: EvidenceFilters = {
    window: windowParam === "all" ? "all" : Number(windowParam),
    repo: optional(params.repo),
    task_type: optional(params.task_type),
    loop: optional(params.loop),
    stage: optional(params.stage),
    provider: optional(params.provider),
    model: optional(params.model),
    runtime: optional(params.runtime),
    transport: optional(params.transport),
  };
  const { evidence, health, recent_decisions, expensive_failures } =
    agentLoopDashboardData(filters);
  const routed = evidence.coverage.routed_episodes;
  const observational = evidence.coverage.observational_episodes;
  const unattributed = evidence.coverage.unattributed_episodes;

  return (
    <main>
      <form className="filter-bar loop-filter" action="/agent-loops" method="get">
        <label className="filter-label" htmlFor="loop-window">
          Window:
        </label>
        <select id="loop-window" className="filter-pill" name="window" defaultValue={windowParam}>
          <option value="7">7 days</option>
          <option value="14">14 days</option>
          <option value="30">30 days</option>
          <option value="all">All time</option>
        </select>
        {(["repo", "task_type", "loop", "stage", "provider", "model", "runtime", "transport"] as const).map((name) => (
          <label className="filter-label loop-filter-field" key={name}>
            <span>{name.replace("_", " ")}:</span>
            <input
              className="filter-pill"
              name={name}
              defaultValue={params[name] ?? ""}
              placeholder="all"
            />
          </label>
        ))}
        <button className="filter-pill filter-submit" type="submit">
          Apply
        </button>
      </form>

      <section className="section">
        <div className="section-header">Coverage &amp; data health</div>
        <div className="kpi-grid">
          <div className="kpi-card kpi-accent">
            <div className="kpi-label">Raw observations</div>
            <div className="kpi-value">{fmtCount(health.observations)}</div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Episodes / outcomes</div>
            <div className="kpi-value">
              {fmtCount(evidence.coverage.tasks)} / {fmtCount(evidence.coverage.outcomes)}
            </div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Routed / observational</div>
            <div className="kpi-value">
              {fmtCount(routed)} / {fmtCount(observational)}
            </div>
          </div>
          <div className={`kpi-card${unattributed > 0 ? " kpi-warn" : ""}`}>
            <div className="kpi-label">Unattributed episodes</div>
            <div className="kpi-value">{fmtCount(unattributed)}</div>
          </div>
          <div className={`kpi-card${health.incomplete_episodes > 0 ? " kpi-warn" : ""}`}>
            <div className="kpi-label">No terminal outcome</div>
            <div className="kpi-value">{fmtCount(health.incomplete_episodes)}</div>
          </div>
          <div
            className={`kpi-card${health.runs_missing_arm_identity > 0 ? " kpi-warn" : ""}`}
          >
            <div className="kpi-label">Runs missing arm ID</div>
            <div className="kpi-value">{fmtCount(health.runs_missing_arm_identity)}</div>
          </div>
          <div
            className={`kpi-card${health.legacy_identity_decisions + health.legacy_identity_runs > 0 ? " kpi-warn" : ""}`}
          >
            <div className="kpi-label">Legacy nil / unknown identity</div>
            <div className="kpi-value">
              {fmtCount(health.legacy_identity_decisions)} / {fmtCount(health.legacy_identity_runs)}
            </div>
          </div>
          <div className={`kpi-card${health.open_quarantine > 0 ? " kpi-warn" : ""}`}>
            <div className="kpi-label">Open quarantine</div>
            <div className="kpi-value">{fmtCount(health.open_quarantine)}</div>
          </div>
          <div
            className={`kpi-card${health.decisions_missing_propensity > 0 ? " kpi-warn" : ""}`}
          >
            <div className="kpi-label">Routes missing propensity</div>
            <div className="kpi-value">{fmtCount(health.decisions_missing_propensity)}</div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Latest observation</div>
            <div className="kpi-value kpi-time">
              {health.latest_occurred_at?.replace("T", " ").replace(".000Z", "Z") ?? "—"}
            </div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Latest ingestion</div>
            <div className="kpi-value kpi-time">
              {health.latest_received_at?.replace("T", " ").replace(".000Z", "Z") ?? "—"}
            </div>
          </div>
        </div>
        <div className="chip-row">
          {health.event_counts.map((event) => (
            <span className={`chip${event.count === 0 ? " chip-stale" : ""}`} key={event.event_name}>
              {event.event_name.replace("agent_loop.", "")} · {fmtCount(event.count)}
            </span>
          ))}
        </div>
        <div className="caption">
          Routed means an initial decision exists. Observational means Blackbox had to use the
          earliest run identity. Unattributed means neither identity exists. The page reads only
          Blackbox&apos;s immutable ledger and rebuildable projections; it does not scan another
          application&apos;s database. Raw ledger and identity-health counts are global; episode and
          arm coverage follows the filters above. Nil/unknown legacy identities remain visible as
          health debt but are excluded from arm economics and every frontier.
        </div>
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Transport / signal</th>
                <th>Service / gateway</th>
                <th>Provider / model / runtime</th>
                <th>Receipts / records</th>
                <th>Accepted / duplicate / opaque</th>
                <th>Replay cursor / lag</th>
                <th>Outbox / quarantine</th>
                <th>Latest receipt</th>
              </tr>
            </thead>
            <tbody>
              {health.transport_sources.length === 0 && (
                <tr className="muted-row">
                  <td colSpan={8}>no OTLP transport health received yet</td>
                </tr>
              )}
              {health.transport_sources.map((source) => (
                <tr key={source.source_key}>
                  <td>{source.transport}<div className="cell-sub">{source.signal}</div></td>
                  <td>
                    {source.service_name ?? "—"}
                    <div className="cell-sub">
                      {source.gateway_name ?? source.collector_name ?? "direct client"}
                      {source.gateway_version ? ` · ${source.gateway_version}` : ""}
                    </div>
                    <div className="cell-sub">
                      {[source.gateway_instance, source.semconv_version && `semconv ${source.semconv_version}`]
                        .filter(Boolean)
                        .join(" · ") || "—"}
                    </div>
                  </td>
                  <td>
                    {[source.provider, source.model, source.runtime].filter(Boolean).join(" / ") || "—"}
                  </td>
                  <td>{fmtCount(source.receipts)} / {fmtCount(source.records)}</td>
                  <td>
                    {fmtCount(source.accepted)} / {fmtCount(source.duplicates)} / {fmtCount(source.opaque)}
                    {source.quarantined > 0 && <div className="cell-sub failure-ratio">{source.quarantined} quarantined</div>}
                  </td>
                  <td>{source.latest_replay_cursor ?? "—"} / {source.replay_lag_events ?? "—"}</td>
                  <td>
                    {source.outbox_pending ?? "—"} / {source.quarantine_pending ?? "—"}
                    {source.outbox_oldest_age_ms !== null && (
                      <div className="cell-sub">oldest {duration(source.outbox_oldest_age_ms)}</div>
                    )}
                  </td>
                  <td className="kpi-time">{source.latest_receipt_at.replace("T", " ")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="section">
        <div className="section-header">Arm economics &amp; outcomes</div>
        <div className="table-wrap">
          <table className="data-table arm-table">
            <thead>
              <tr>
                <th>Initial arm</th>
                <th>Evidence</th>
                <th>Success</th>
                <th>Clean</th>
                <th>First pass</th>
                <th>Charged / success</th>
                <th>Marginal / success</th>
                <th>API-equiv / success</th>
              </tr>
            </thead>
            <tbody>
              {evidence.arms.length === 0 && (
                <tr className="muted-row">
                  <td colSpan={8}>no arm evidence in this window</td>
                </tr>
              )}
              {evidence.arms.map((arm) => (
                <tr key={arm.arm_id}>
                  <td>
                    <div className="arm-title">{arm.model}</div>
                    <div className="cell-sub">{arm.arm_id}</div>
                    <div className="cell-sub">
                      {[arm.provider, arm.effort, arm.agent].filter(Boolean).join(" · ") || "—"}
                    </div>
                  </td>
                  <td>
                    <span className={arm.evidence_basis === "routed" ? "badge-good" : "badge-warn"}>
                      {arm.evidence_basis}
                    </span>
                    <div className="cell-sub">
                      {arm.outcomes} outcomes · {arm.runs} runs
                    </div>
                    <div className="cell-sub">
                      {arm.reliable ? "reliable (n≥5)" : "learning (n<5)"}
                    </div>
                  </td>
                  <td>{rate(arm.success_rate, arm.successes, arm.outcomes)}</td>
                  <td>{rate(arm.clean_rate, arm.quality_clean, arm.quality_settled)}</td>
                  <td>
                    {rate(
                      arm.first_pass_rate,
                      arm.first_pass_passes,
                      arm.first_pass_evaluations,
                    )}
                  </td>
                  <td>
                    <div>{money(arm.costs.charged.per_success_usd)}</div>
                    <FrontierMark active={arm.frontier.charged} />
                  </td>
                  <td>
                    <div>{money(arm.costs.marginal.per_success_usd)}</div>
                    <FrontierMark active={arm.frontier.marginal} />
                  </td>
                  <td>
                    <div>{money(arm.costs.api_equivalent.per_success_usd)}</div>
                    <FrontierMark active={arm.frontier.api_equivalent} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="caption">
          Every retry and escalation stays in the initial arm&apos;s numerator. Cost per success
          therefore includes failures and abandoned spend. Frontier membership requires at least
          five terminal outcomes and routed—not observational—evidence. The three valuations are
          intentionally separate.
        </div>
      </section>

      <section className="section">
        <div className="section-header">Execution &amp; final-owner drilldown</div>
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Initial route arm</th>
                <th>Actual execution arm</th>
                <th>Runs / final</th>
                <th>Tokens</th>
                <th>Duration</th>
                <th>Charged</th>
                <th>Marginal</th>
                <th>API-equivalent</th>
              </tr>
            </thead>
            <tbody>
              {evidence.arms.flatMap((arm) =>
                arm.execution_arms.map((owner) => (
                  <tr key={`${arm.arm_id}:${owner.arm_id}`}>
                    <td>
                      {arm.model}
                      <div className="cell-sub">{arm.arm_id}</div>
                    </td>
                    <td>
                      {owner.model}
                      <div className="cell-sub">{owner.arm_id}</div>
                    </td>
                    <td>
                      {owner.runs} / {owner.final_runs}
                    </td>
                    <td>{fmtTokens(owner.tokens.total)}</td>
                    <td>{duration(owner.duration_ms)}</td>
                    <td>{fmtMoney(owner.costs.charged_usd)}</td>
                    <td>{fmtMoney(owner.costs.marginal_usd)}</td>
                    <td>{fmtMoney(owner.costs.api_equivalent_usd)}</td>
                  </tr>
                )),
              )}
              {evidence.arms.every((arm) => arm.execution_arms.length === 0) && (
                <tr className="muted-row">
                  <td colSpan={8}>no execution ownership evidence in this window</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <div className="caption">
          Initial arm owns policy credit and full episode cost. Actual execution and final-owner
          counts remain visible here so escalations are auditable rather than erased.
        </div>
      </section>

      <section className="section">
        <div className="section-header">Expensive failed episodes</div>
        <div className="section-note">
          Failed episodes shown when API-equivalent run cost consumed at least 80% of the route
          decision&apos;s declared <code>budgets.cost_usd</code> cap. {health.capped_failures} failed
          episode(s) supplied a comparable cap.
        </div>
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Task / episode</th>
                <th>Initial → final</th>
                <th>Cap consumed</th>
                <th>Runs</th>
                <th>Tokens / time</th>
                <th>Charged</th>
                <th>Marginal</th>
                <th>API-equivalent</th>
              </tr>
            </thead>
            <tbody>
              {expensive_failures.length === 0 && (
                <tr className="muted-row">
                  <td colSpan={8}>no failed episode crossed the 80% threshold with a declared cap</td>
                </tr>
              )}
              {expensive_failures.map((failure) => (
                <tr key={`${failure.task_id}:${failure.episode_id}`}>
                  <td>
                    {failure.task_id}
                    <div className="cell-sub">{failure.episode_id}</div>
                    <div className="cell-sub">{failure.trace_id ?? "no trace"}</div>
                  </td>
                  <td>
                    {failure.initial_model} → {failure.final_model ?? "unknown"}
                  </td>
                  <td className="failure-ratio">
                    {fmtPct(failure.cap_ratio)}
                    <div className="cell-sub">
                      {fmtMoney(failure.consumed_usd)} / {fmtMoney(failure.cap_usd)}
                    </div>
                  </td>
                  <td>{failure.runs}</td>
                  <td>
                    {fmtTokens(failure.tokens)} / {duration(failure.duration_ms)}
                  </td>
                  <td>{fmtMoney(failure.charged_usd)}</td>
                  <td>{fmtMoney(failure.marginal_usd)}</td>
                  <td>{fmtMoney(failure.api_equivalent_usd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="section">
        <div className="section-header">Recent route decision audit</div>
        <div className="audit-list">
          {recent_decisions.length === 0 && <div className="section-note">no route decisions yet</div>}
          {recent_decisions.map((decision) => (
            <details className="audit-card" key={decision.event_id}>
              <summary>
                <span className={decision.initial ? "badge-good" : "badge-warn"}>
                  {decision.initial ? "initial" : "reroute"}
                </span>
                <span>{decision.occurred_at.replace("T", " ")}</span>
                <strong>{decision.selected.model}</strong>
                <span>{decision.stage ?? "no stage"}</span>
                <span>{decision.task_id}</span>
              </summary>
              <div className="audit-meta">
                <div><span>event</span><code>{decision.event_id}</code></div>
                <div><span>task / episode</span><code>{decision.task_id} / {decision.episode_id}</code></div>
                <div><span>attempt</span><code>{decision.attempt_id ?? "—"}</code></div>
                <div><span>trace / span</span><code>{decision.trace_id ?? "—"} / {decision.span_id ?? "—"}</code></div>
                <div><span>repo / type</span><code>{decision.repo ?? "—"} / {decision.task_type ?? "—"}</code></div>
                <div><span>selected arm</span><code>{decision.selected.arm_id}</code></div>
                <div><span>propensity</span><code>{decision.selection_probability ?? "—"}</code></div>
                <div><span>policy</span><code>{decision.policy.name ?? "—"} / {decision.policy.version ?? "—"}</code></div>
                <div><span>budgets</span><code>{JSON.stringify(decision.budgets)}</code></div>
              </div>
              <table className="data-table candidate-table">
                <thead>
                  <tr>
                    <th>Candidate arm</th>
                    <th>Model</th>
                    <th>Provider / effort</th>
                    <th>Eligible</th>
                    <th>Propensity</th>
                    <th>Expected success</th>
                    <th>Expected cost</th>
                  </tr>
                </thead>
                <tbody>
                  {decision.candidates.length === 0 && (
                    <tr className="muted-row"><td colSpan={7}>candidate set not emitted</td></tr>
                  )}
                  {decision.candidates.map((candidate, index) => (
                    <tr key={`${value(candidate.arm_id)}:${index}`}>
                      <td>{value(candidate.arm_id)}</td>
                      <td>{value(candidate.model)}</td>
                      <td>{value(candidate.provider)} / {value(candidate.effort)}</td>
                      <td>{value(candidate.eligible)}</td>
                      <td>{value(candidate.selection_probability)}</td>
                      <td>{value(candidate.expected_success)}</td>
                      <td>{value(candidate.expected_cost_usd)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </details>
          ))}
        </div>
        <div className="caption">
          Expand a decision to inspect its candidate set, logged propensity, policy, budget, and
          correlation identifiers. These are audit facts, not recomputed guesses.
        </div>
      </section>
    </main>
  );
}
