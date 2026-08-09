import type Database from "better-sqlite3";
import { withStore } from "../store";
import {
  agentLoopScopedEpisodeKeys,
  buildAgentLoopEvidenceSnapshot,
  scopedAgentLoopRows,
  type EvidenceFilters,
} from "./evidence";
import { AGENT_LOOP_EVENT_NAMES } from "./contract";

type JsonObject = Record<string, unknown>;

interface DecisionRow {
  event_id: string;
  occurred_at: string;
  task_id: string;
  episode_id: string;
  attempt_id: string | null;
  stage: string | null;
  trace_id: string | null;
  span_id: string | null;
  arm_id: string;
  model: string;
  provider: string | null;
  effort: string | null;
  agent: string | null;
  runtime: string | null;
  policy_name: string | null;
  policy_version: string | null;
  selection_probability: number | null;
  candidates_json: string;
  budgets_json: string;
  repo: string | null;
  task_type: string | null;
  task_occurred_at: string | null;
  loop_name: string | null;
  initial: number;
}

interface RunRow {
  run_id: string;
  task_id: string;
  episode_id: string;
  arm_id: string | null;
  model: string | null;
  completed_at: string | null;
  input_tokens: number;
  output_tokens: number;
  charged_usd: number;
  marginal_usd: number;
  api_equivalent_usd: number;
  duration_ms: number | null;
}

interface OutcomeRow {
  task_id: string;
  episode_id: string;
  run_id: string | null;
  status: string | null;
  success: number | null;
  completed_at: string | null;
}

export interface TransportHealthRow {
  source_key: string;
  transport: string;
  signal: string;
  service_name: string | null;
  service_instance_id: string | null;
  gateway_name: string | null;
  gateway_version: string | null;
  gateway_instance: string | null;
  collector_name: string | null;
  semconv_version: string | null;
  provider: string | null;
  model: string | null;
  runtime: string | null;
  arm_id: string | null;
  effort: string | null;
  agent: string | null;
  latest_receipt_at: string;
  latest_observed_at: string | null;
  latest_replay_cursor: string | null;
  replay_lag_events: number | null;
  outbox_pending: number | null;
  outbox_oldest_age_ms: number | null;
  quarantine_pending: number | null;
  receipts: number;
  records: number;
  accepted: number;
  duplicates: number;
  opaque: number;
  quarantined: number;
}

export interface RouteDecisionAudit {
  event_id: string;
  occurred_at: string;
  initial: boolean;
  task_id: string;
  episode_id: string;
  attempt_id: string | null;
  stage: string | null;
  trace_id: string | null;
  span_id: string | null;
  repo: string | null;
  task_type: string | null;
  selected: {
    arm_id: string;
    model: string;
    provider: string | null;
    effort: string | null;
    agent: string | null;
    runtime: string | null;
  };
  selection_probability: number | null;
  policy: { name: string | null; version: string | null };
  candidates: JsonObject[];
  budgets: JsonObject;
}

export interface ExpensiveFailure {
  task_id: string;
  episode_id: string;
  completed_at: string | null;
  status: string | null;
  initial_arm_id: string;
  initial_model: string;
  final_arm_id: string | null;
  final_model: string | null;
  trace_id: string | null;
  cap_usd: number;
  comparison_basis: "api_equivalent_usd";
  consumed_usd: number;
  cap_ratio: number;
  runs: number;
  tokens: number;
  duration_ms: number;
  charged_usd: number;
  marginal_usd: number;
  api_equivalent_usd: number;
}

function parseObject(raw: string): JsonObject {
  try {
    const value = JSON.parse(raw) as unknown;
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as JsonObject)
      : {};
  } catch {
    return {};
  }
}

function parseObjects(raw: string): JsonObject[] {
  try {
    const value = JSON.parse(raw) as unknown;
    return Array.isArray(value)
      ? value.filter(
          (item): item is JsonObject =>
            typeof item === "object" && item !== null && !Array.isArray(item),
        )
      : [];
  } catch {
    return [];
  }
}

function key(taskId: string, episodeId: string): string {
  return `${taskId}\u0000${episodeId}`;
}

function economicsIdentityUsable(armId: string, model: string): boolean {
  const invalid = new Set(["", "nil", "null", "unknown"]);
  return !invalid.has(armId.trim().toLowerCase()) && !invalid.has(model.trim().toLowerCase());
}

function decisionRows(
  db: Database.Database,
  keys: Array<{ task_id: string; episode_id: string }>,
  recentOnly = false,
): DecisionRow[] {
  if (keys.length === 0) return [];
  return db
    .prepare(
      `SELECT d.*, t.repo, t.task_type, t.occurred_at AS task_occurred_at,
              t.loop_name,
              CASE WHEN d.event_id = (
                SELECT first.event_id FROM agent_loop_decisions first
                WHERE first.task_id = d.task_id AND first.episode_id = d.episode_id
                ORDER BY first.occurred_at, first.event_id LIMIT 1
              ) THEN 1 ELSE 0 END AS initial
       FROM json_each(?) scoped
       JOIN agent_loop_decisions d
         ON d.task_id = json_extract(scoped.value, '$.task_id')
        AND d.episode_id = json_extract(scoped.value, '$.episode_id')
       LEFT JOIN agent_loop_tasks t
         ON t.task_id = d.task_id AND t.episode_id = d.episode_id
       ORDER BY d.occurred_at ${recentOnly ? "DESC" : "ASC"},
                d.event_id ${recentOnly ? "DESC" : "ASC"}
       ${recentOnly ? "LIMIT 25" : ""}`,
    )
    .all(JSON.stringify(keys)) as DecisionRow[];
}

function auditRows(rows: DecisionRow[]): RouteDecisionAudit[] {
  return rows
    .map((row) => {
      return {
        event_id: row.event_id,
        occurred_at: row.occurred_at,
        initial: row.initial === 1,
        task_id: row.task_id,
        episode_id: row.episode_id,
        attempt_id: row.attempt_id,
        stage: row.stage,
        trace_id: row.trace_id,
        span_id: row.span_id,
        repo: row.repo,
        task_type: row.task_type,
        selected: {
          arm_id: row.arm_id,
          model: row.model,
          provider: row.provider,
          effort: row.effort,
          agent: row.agent,
          runtime: row.runtime,
        },
        selection_probability: row.selection_probability,
        policy: { name: row.policy_name, version: row.policy_version },
        candidates: parseObjects(row.candidates_json),
        budgets: parseObject(row.budgets_json),
      };
    });
}

function expensiveFailures(
  decisions: DecisionRow[],
  runs: RunRow[],
  outcomes: OutcomeRow[],
): { failures: ExpensiveFailure[]; cappedFailures: number } {
  const firstDecision = new Map<string, DecisionRow>();
  for (const decision of decisions) {
    const episode = key(decision.task_id, decision.episode_id);
    if (!firstDecision.has(episode)) firstDecision.set(episode, decision);
  }
  const runsByEpisode = new Map<string, RunRow[]>();
  for (const run of runs) {
    const episode = key(run.task_id, run.episode_id);
    runsByEpisode.set(episode, [...(runsByEpisode.get(episode) ?? []), run]);
  }

  let cappedFailures = 0;
  const failures: ExpensiveFailure[] = [];
  for (const outcome of outcomes.filter((row) => row.success === 0)) {
    const episode = key(outcome.task_id, outcome.episode_id);
    const decision = firstDecision.get(episode);
    if (!decision || !economicsIdentityUsable(decision.arm_id, decision.model)) continue;
    const cap = parseObject(decision.budgets_json).cost_usd;
    if (typeof cap !== "number" || !Number.isFinite(cap) || cap <= 0) continue;
    cappedFailures += 1;
    const episodeRuns = runsByEpisode.get(episode) ?? [];
    const api = episodeRuns.reduce((sum, run) => sum + run.api_equivalent_usd, 0);
    const final =
      (outcome.run_id && episodeRuns.find((run) => run.run_id === outcome.run_id)) ||
      [...episodeRuns]
        .filter((run) => run.completed_at !== null)
        .sort((a, b) => (a.completed_at ?? "").localeCompare(b.completed_at ?? ""))
        .at(-1) ||
      null;
    const capRatio = api / cap;
    if (capRatio < 0.8) continue;
    failures.push({
      task_id: outcome.task_id,
      episode_id: outcome.episode_id,
      completed_at: outcome.completed_at,
      status: outcome.status,
      initial_arm_id: decision.arm_id,
      initial_model: decision.model,
      final_arm_id: final?.arm_id ?? null,
      final_model: final?.model ?? null,
      trace_id: decision.trace_id,
      cap_usd: cap,
      comparison_basis: "api_equivalent_usd",
      consumed_usd: api,
      cap_ratio: capRatio,
      runs: episodeRuns.length,
      tokens: episodeRuns.reduce(
        (sum, run) => sum + run.input_tokens + run.output_tokens,
        0,
      ),
      duration_ms: episodeRuns.reduce((sum, run) => sum + (run.duration_ms ?? 0), 0),
      charged_usd: episodeRuns.reduce((sum, run) => sum + run.charged_usd, 0),
      marginal_usd: episodeRuns.reduce((sum, run) => sum + run.marginal_usd, 0),
      api_equivalent_usd: api,
    });
  }
  return {
    failures: failures.sort((a, b) => b.cap_ratio - a.cap_ratio),
    cappedFailures,
  };
}

export function agentLoopDashboardData(filters: EvidenceFilters = {}, dbPath?: string) {
  return withStore((db) => db.transaction(() => {
    const evidence = buildAgentLoopEvidenceSnapshot(db, filters);
    const episodeKeys = agentLoopScopedEpisodeKeys(db, filters);
    const decisions = decisionRows(db, episodeKeys);
    const runs = scopedAgentLoopRows<RunRow>(db, "agent_loop_runs", episodeKeys);
    const outcomes = scopedAgentLoopRows<OutcomeRow>(db, "agent_loop_outcomes", episodeKeys);
    const observations = db
      .prepare(
        `SELECT COALESCE(SUM(observations), 0) AS total,
                MAX(latest_occurred_at) AS latest_occurred_at,
                MAX(latest_received_at) AS latest_received_at
         FROM agent_loop_event_health`,
      )
      .get() as {
      total: number;
      latest_occurred_at: string | null;
      latest_received_at: string | null;
    };
    const rawEventCounts = db
      .prepare(
        `SELECT event_name, observations AS count
         FROM agent_loop_event_health ORDER BY event_name`,
      )
      .all() as { event_name: string; count: number }[];
    const countByEvent = new Map(
      rawEventCounts.map((row) => [row.event_name, row.count]),
    );
    const eventCounts = AGENT_LOOP_EVENT_NAMES.map((event_name) => ({
      event_name,
      count: countByEvent.get(event_name) ?? 0,
    }));
    const projectionHealth = db
      .prepare(`SELECT * FROM agent_loop_projection_health WHERE singleton = 1`)
      .get() as {
      runs_missing_arm_identity: number;
      decisions_missing_propensity: number;
      legacy_identity_decisions: number;
      legacy_identity_runs: number;
    };
    const transportSources = db
      .prepare(`SELECT * FROM agent_loop_transport_health ORDER BY latest_receipt_at DESC`)
      .all() as TransportHealthRow[];
    const openQuarantine = (
      db
        .prepare(`SELECT COUNT(*) AS n FROM agent_loop_quarantine WHERE resolved_at IS NULL`)
        .get() as { n: number }
    ).n;
    const { failures, cappedFailures } = expensiveFailures(decisions, runs, outcomes);
    return {
      evidence,
      health: {
        observations: observations.total,
        latest_occurred_at: observations.latest_occurred_at,
        latest_received_at: observations.latest_received_at,
        event_counts: eventCounts,
        incomplete_episodes: evidence.coverage.tasks - evidence.coverage.outcomes,
        missing_route_episodes:
          evidence.coverage.observational_episodes + evidence.coverage.unattributed_episodes,
        runs_missing_arm_identity: projectionHealth.runs_missing_arm_identity,
        decisions_missing_propensity: projectionHealth.decisions_missing_propensity,
        legacy_identity_decisions: projectionHealth.legacy_identity_decisions,
        legacy_identity_runs: projectionHealth.legacy_identity_runs,
        open_quarantine: openQuarantine,
        transport_sources: transportSources,
        capped_failures: cappedFailures,
        expensive_failures: failures.length,
      },
      recent_decisions: auditRows(decisionRows(db, episodeKeys, true)),
      expensive_failures: failures,
    };
  })(), dbPath);
}

export type AgentLoopDashboardData = ReturnType<typeof agentLoopDashboardData>;
