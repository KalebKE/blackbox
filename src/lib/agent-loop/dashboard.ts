import type Database from "better-sqlite3";
import { withStore } from "../store";
import {
  buildAgentLoopEvidenceSnapshot,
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

function decisionRows(db: Database.Database): DecisionRow[] {
  return db
    .prepare(
      `SELECT d.*, t.repo, t.task_type, t.occurred_at AS task_occurred_at,
              t.loop_name
       FROM agent_loop_decisions d
       LEFT JOIN agent_loop_tasks t
         ON t.task_id = d.task_id AND t.episode_id = d.episode_id
       ORDER BY d.occurred_at, d.event_id`,
    )
    .all() as DecisionRow[];
}

function scopedDecisions(rows: DecisionRow[], filters: EvidenceFilters): DecisionRow[] {
  const firstByEpisode = new Map<string, DecisionRow>();
  for (const row of rows) {
    const episode = key(row.task_id, row.episode_id);
    if (!firstByEpisode.has(episode)) firstByEpisode.set(episode, row);
  }
  const cutoff =
    filters.window === "all"
      ? null
      : new Date(
          Date.now() - Math.max(filters.window ?? 30, 1) * 86_400_000,
        ).toISOString();
  const included = new Set(
    [...firstByEpisode.entries()]
      .filter(([, first]) => {
        return (
          (cutoff === null ||
            (first.task_occurred_at !== null && first.task_occurred_at >= cutoff)) &&
          (!filters.repo || first.repo === filters.repo) &&
          (!filters.task_type || first.task_type === filters.task_type) &&
          (!filters.loop || first.loop_name === filters.loop) &&
          (!filters.stage || first.stage === filters.stage)
        );
      })
      .map(([episode]) => episode),
  );
  return rows.filter((row) => included.has(key(row.task_id, row.episode_id)));
}

function auditRows(rows: DecisionRow[]): RouteDecisionAudit[] {
  const seen = new Set<string>();
  return rows
    .map((row) => {
      const episode = key(row.task_id, row.episode_id);
      const initial = !seen.has(episode);
      seen.add(episode);
      return {
        event_id: row.event_id,
        occurred_at: row.occurred_at,
        initial,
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
    })
    .reverse()
    .slice(0, 25);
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
    if (!decision) continue;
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
    const allDecisions = decisionRows(db);
    const decisions = scopedDecisions(allDecisions, filters);
    const episodeKeys = new Set(
      decisions.map((decision) => key(decision.task_id, decision.episode_id)),
    );
    const allRuns = db.prepare("SELECT * FROM agent_loop_runs").all() as RunRow[];
    const runs = allRuns.filter((run) =>
      episodeKeys.has(key(run.task_id, run.episode_id)),
    );
    const outcomes = (
      db.prepare("SELECT * FROM agent_loop_outcomes").all() as OutcomeRow[]
    ).filter((outcome) => episodeKeys.has(key(outcome.task_id, outcome.episode_id)));
    const observations = db
      .prepare(
        `SELECT COUNT(*) AS total, MAX(occurred_at) AS latest_occurred_at,
                MAX(received_at) AS latest_received_at
         FROM agent_loop_observations`,
      )
      .get() as {
      total: number;
      latest_occurred_at: string | null;
      latest_received_at: string | null;
    };
    const rawEventCounts = db
      .prepare(
        `SELECT event_name, COUNT(*) AS count
         FROM agent_loop_observations GROUP BY event_name ORDER BY event_name`,
      )
      .all() as { event_name: string; count: number }[];
    const countByEvent = new Map(
      rawEventCounts.map((row) => [row.event_name, row.count]),
    );
    const eventCounts = AGENT_LOOP_EVENT_NAMES.map((event_name) => ({
      event_name,
      count: countByEvent.get(event_name) ?? 0,
    }));
    const noRunOwner = allRuns.filter(
      (run) => run.arm_id === null || run.model === null,
    ).length;
    const missingPropensity = allDecisions.filter(
      (decision) => decision.selection_probability === null,
    ).length;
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
        runs_missing_arm_identity: noRunOwner,
        decisions_missing_propensity: missingPropensity,
        capped_failures: cappedFailures,
        expensive_failures: failures.length,
      },
      recent_decisions: auditRows(decisions),
      expensive_failures: failures,
    };
  })(), dbPath);
}

export type AgentLoopDashboardData = ReturnType<typeof agentLoopDashboardData>;
