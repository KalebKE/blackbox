import type Database from "better-sqlite3";
import { withStore } from "../store";
import { AGENT_LOOP_SCHEMA_VERSION } from "./contract";

export type EvidenceWindow = number | "all";

export interface EvidenceFilters {
  window?: EvidenceWindow;
  repo?: string | null;
  task_type?: string | null;
  loop?: string | null;
  stage?: string | null;
  provider?: string | null;
  model?: string | null;
  runtime?: string | null;
  transport?: string | null;
}

interface TaskRow {
  task_id: string;
  episode_id: string;
  occurred_at: string | null;
  loop_name: string | null;
  repo: string | null;
  task_type: string | null;
}

interface ArmIdentity {
  arm_id: string;
  model: string;
  provider: string | null;
  effort: string | null;
  agent: string | null;
  runtime: string | null;
  scaffold_version: string | null;
  prompt_profile_version: string | null;
  tool_profile_version: string | null;
  policy_version: string | null;
  billing_plan_id: string | null;
  billing_mode: string | null;
}

interface DecisionRow extends ArmIdentity {
  event_id: string;
  occurred_at: string;
  task_id: string;
  episode_id: string;
  selection_probability: number | null;
  stage: string | null;
}

interface RunRow {
  run_id: string;
  task_id: string;
  episode_id: string;
  stage: string | null;
  completed_event_id: string | null;
  started_at: string | null;
  completed_at: string | null;
  status: string | null;
  arm_id: string | null;
  model: string | null;
  provider: string | null;
  effort: string | null;
  agent: string | null;
  runtime: string | null;
  scaffold_version: string | null;
  prompt_profile_version: string | null;
  tool_profile_version: string | null;
  policy_version: string | null;
  billing_plan_id: string | null;
  billing_mode: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cache_write_1h_tokens: number;
  reasoning_tokens: number;
  tool_calls: number;
  charged_usd: number;
  marginal_usd: number;
  api_equivalent_usd: number;
  duration_ms: number | null;
}

interface EvaluationRow {
  event_id: string;
  task_id: string;
  episode_id: string;
  run_id: string | null;
  stage: string | null;
  verdict: string;
  occurred_at: string;
}

interface OutcomeRow {
  task_id: string;
  episode_id: string;
  run_id: string | null;
  success: number | null;
  quality_updated_at: string | null;
  quality_json: string;
}

export interface TokenEvidence {
  input: number;
  output: number;
  cache_read: number;
  /** Total cache-creation tokens; cache_write_1h is a subset, not additive. */
  cache_write: number;
  cache_write_1h: number;
  reasoning: number;
  total: number;
}

export interface CostEvidence {
  total_usd: number;
  failure_usd: number;
  per_success_usd: number | null;
}

export interface ExecutionArmEvidence extends ArmIdentity {
  runs: number;
  completed_runs: number;
  final_runs: number;
  tokens: TokenEvidence;
  tool_calls: number;
  duration_ms: number;
  costs: {
    charged_usd: number;
    marginal_usd: number;
    api_equivalent_usd: number;
  };
}

export interface ArmEvidence extends ArmIdentity {
  evidence_basis: "routed" | "observational";
  episodes: number;
  routed_episodes: number;
  observational_episodes: number;
  decisions: number;
  mean_selection_probability: number | null;
  runs: number;
  completed_runs: number;
  outcomes: number;
  successes: number;
  failures: number;
  unsettled_episodes: number;
  success_rate: number | null;
  quality_settled: number;
  quality_clean: number;
  clean_rate: number | null;
  first_pass_evaluations: number;
  first_pass_passes: number;
  first_pass_rate: number | null;
  tokens: TokenEvidence;
  tool_calls: number;
  mean_episode_duration_ms: number | null;
  costs: {
    charged: CostEvidence;
    marginal: CostEvidence;
    api_equivalent: CostEvidence;
  };
  execution_arms: ExecutionArmEvidence[];
  reliable: boolean;
  frontier: {
    charged: boolean;
    marginal: boolean;
    api_equivalent: boolean;
  };
}

interface ResourceAcc {
  runs: number;
  completed: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h: number;
  reasoning: number;
  toolCalls: number;
  duration: number;
  charged: number;
  marginal: number;
  api: number;
}

interface ExecutionAcc extends ResourceAcc {
  identity: ArmIdentity;
  finalRuns: number;
}

interface Acc extends ResourceAcc {
  identity: ArmIdentity;
  routedEpisodes: number;
  observationalEpisodes: number;
  probabilitySum: number;
  probabilityN: number;
  outcomes: number;
  success: number;
  failure: number;
  qualityN: number;
  qualityClean: number;
  evalN: number;
  evalPass: number;
  failureCharged: number;
  failureMarginal: number;
  failureApi: number;
  execution: Map<string, ExecutionAcc>;
}

interface EpisodeAttribution {
  evidence: Acc;
  mode: "routed" | "observational";
  decision: DecisionRow | null;
}

const MIN_RELIABLE_OUTCOMES = 5;
const UNKNOWN_EXECUTION_ARM = "unknown";
const round = (n: number, places = 4): number => {
  const factor = 10 ** places;
  return Math.round(n * factor) / factor;
};

function episodeKey(taskId: string, episodeId: string): string {
  return `${taskId}\u0000${episodeId}`;
}

function parseQuality(raw: string): { settled: boolean; clean: boolean } {
  try {
    const quality = JSON.parse(raw) as Record<string, unknown>;
    if (typeof quality.clean === "boolean")
      return { settled: true, clean: quality.clean };
    if (typeof quality.reworked === "boolean")
      return { settled: true, clean: !quality.reworked };
  } catch {
    // A corrupt disposable projection is missing evidence, not a negative verdict.
  }
  return { settled: false, clean: false };
}

function resourceAcc(): ResourceAcc {
  return {
    runs: 0,
    completed: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cacheWrite1h: 0,
    reasoning: 0,
    toolCalls: 0,
    duration: 0,
    charged: 0,
    marginal: 0,
    api: 0,
  };
}

function usableIdentity(armId: string | null, model: string | null): boolean {
  const unusable = new Set(["", "nil", "null", "unknown"]);
  return (
    armId !== null &&
    model !== null &&
    !unusable.has(armId.trim().toLowerCase()) &&
    !unusable.has(model.trim().toLowerCase())
  );
}

function decisionIdentity(row: DecisionRow): ArmIdentity | null {
  if (!usableIdentity(row.arm_id, row.model)) return null;
  return {
    arm_id: row.arm_id as string,
    model: row.model as string,
    provider: row.provider,
    effort: row.effort,
    agent: row.agent,
    runtime: row.runtime,
    scaffold_version: row.scaffold_version,
    prompt_profile_version: row.prompt_profile_version,
    tool_profile_version: row.tool_profile_version,
    policy_version: row.policy_version,
    billing_plan_id: row.billing_plan_id,
    billing_mode: row.billing_mode,
  };
}

function runIdentity(row: RunRow): ArmIdentity | null {
  if (!usableIdentity(row.arm_id, row.model)) return null;
  return {
    arm_id: row.arm_id as string,
    model: row.model as string,
    provider: row.provider,
    effort: row.effort,
    agent: row.agent,
    runtime: row.runtime,
    scaffold_version: row.scaffold_version,
    prompt_profile_version: row.prompt_profile_version,
    tool_profile_version: row.tool_profile_version,
    policy_version: row.policy_version,
    billing_plan_id: row.billing_plan_id,
    billing_mode: row.billing_mode,
  };
}

function createAcc(identity: ArmIdentity): Acc {
  return {
    identity,
    ...resourceAcc(),
    routedEpisodes: 0,
    observationalEpisodes: 0,
    probabilitySum: 0,
    probabilityN: 0,
    outcomes: 0,
    success: 0,
    failure: 0,
    qualityN: 0,
    qualityClean: 0,
    evalN: 0,
    evalPass: 0,
    failureCharged: 0,
    failureMarginal: 0,
    failureApi: 0,
    execution: new Map(),
  };
}

function addRun(resources: ResourceAcc, run: RunRow): void {
  resources.runs += 1;
  if (run.completed_event_id !== null) resources.completed += 1;
  resources.input += run.input_tokens;
  resources.output += run.output_tokens;
  resources.cacheRead += run.cache_read_tokens;
  resources.cacheWrite += run.cache_write_tokens;
  resources.cacheWrite1h += run.cache_write_1h_tokens;
  resources.reasoning += run.reasoning_tokens;
  resources.toolCalls += run.tool_calls;
  resources.duration += run.duration_ms ?? 0;
  resources.charged += run.charged_usd;
  resources.marginal += run.marginal_usd;
  resources.api += run.api_equivalent_usd;
}

function tokenEvidence(resources: ResourceAcc): TokenEvidence {
  return {
    input: resources.input,
    output: resources.output,
    cache_read: resources.cacheRead,
    cache_write: resources.cacheWrite,
    cache_write_1h: resources.cacheWrite1h,
    reasoning: resources.reasoning,
    // Contract totals are inclusive. Cache buckets are input subtypes and
    // reasoning is an output subtype, so adding them would double count.
    total: resources.input + resources.output,
  };
}

function frontier(rows: ArmEvidence[], cost: keyof ArmEvidence["costs"]): Set<string> {
  const points = rows
    .filter(
      (row) =>
        row.reliable &&
        row.evidence_basis === "routed" &&
        row.success_rate !== null &&
        row.costs[cost].per_success_usd !== null,
    )
    .map((row) => ({
      id: row.arm_id,
      x: row.costs[cost].per_success_usd as number,
      y: row.success_rate as number,
    }))
    .sort((a, b) => a.x - b.x || b.y - a.y);
  const hull: { id: string; x: number; y: number }[] = [{ id: "", x: 0, y: 0 }];
  for (const point of points) {
    if (point.y <= hull[hull.length - 1].y) continue;
    while (hull.length > 1) {
      const a = hull[hull.length - 2];
      const b = hull[hull.length - 1];
      const ab = (b.y - a.y) / Math.max(b.x - a.x, 1e-9);
      const ap = (point.y - a.y) / Math.max(point.x - a.x, 1e-9);
      if (ap >= ab) hull.pop();
      else break;
    }
    hull.push(point);
  }
  return new Set(hull.slice(1).map((point) => point.id));
}

function initialIdentityExpression(column: string): string {
  return `CASE WHEN t.route_event_id IS NOT NULL
    THEN t.route_${column} ELSE t.fallback_${column} END`;
}

export function scopedAgentLoopRows<T>(
  db: Database.Database,
  table:
    | "agent_loop_decisions"
    | "agent_loop_runs"
    | "agent_loop_evaluations"
    | "agent_loop_outcomes",
  keys: Array<{ task_id: string; episode_id: string }>,
): T[] {
  if (keys.length === 0) return [];
  return db
    .prepare(
      `SELECT row.*
       FROM json_each(?) scoped
       JOIN ${table} row
         ON row.task_id = json_extract(scoped.value, '$.task_id')
        AND row.episode_id = json_extract(scoped.value, '$.episode_id')`,
    )
    .all(JSON.stringify(keys)) as T[];
}

function normalizedFilters(input: EvidenceFilters) {
  return {
    window: input.window ?? 30,
    repo: input.repo ?? null,
    task_type: input.task_type ?? null,
    loop: input.loop ?? null,
    stage: input.stage ?? null,
    provider: input.provider ?? null,
    model: input.model ?? null,
    runtime: input.runtime ?? null,
    transport: input.transport ?? null,
  };
}

function loadScopedTasks(db: Database.Database, input: EvidenceFilters): TaskRow[] {
  const filters = normalizedFilters(input);
  const cutoff =
    filters.window === "all"
      ? null
      : new Date(Date.now() - Math.max(filters.window, 1) * 86_400_000).toISOString();
  const predicates = [
    "(@cutoff IS NULL OR t.occurred_at >= @cutoff)",
    "(@repo IS NULL OR t.repo = @repo)",
    "(@task_type IS NULL OR t.task_type = @task_type)",
    "(@loop IS NULL OR t.loop_name = @loop)",
    `(@stage IS NULL OR ${initialIdentityExpression("stage")} = @stage)`,
    `(@provider IS NULL OR ${initialIdentityExpression("provider")} = @provider)`,
    `(@model IS NULL OR ${initialIdentityExpression("model")} = @model)`,
    `(@runtime IS NULL OR ${initialIdentityExpression("runtime")} = @runtime)`,
    `(@transport IS NULL OR EXISTS (
       SELECT 1 FROM agent_loop_observations transport_observation
       JOIN agent_loop_transport_records transport_record
         ON transport_record.event_id = transport_observation.event_id
       WHERE transport_observation.task_id = t.task_id
         AND transport_observation.episode_id = t.episode_id
         AND transport_record.transport = @transport
     ))`,
  ];
  return db
    .prepare(
      `SELECT t.task_id, t.episode_id, t.occurred_at, t.loop_name, t.repo, t.task_type
       FROM agent_loop_tasks t
       WHERE ${predicates.join(" AND ")}
       ORDER BY t.occurred_at, t.task_id, t.episode_id`,
    )
    .all({ cutoff, ...filters }) as TaskRow[];
}

export function agentLoopScopedEpisodeKeys(
  db: Database.Database,
  filters: EvidenceFilters = {},
): Array<{ task_id: string; episode_id: string }> {
  return loadScopedTasks(db, filters).map(({ task_id, episode_id }) => ({
    task_id,
    episode_id,
  }));
}

function build(db: Database.Database, input: EvidenceFilters) {
  const filters = normalizedFilters(input);
  const scopedTasks = loadScopedTasks(db, input);
  const candidateKeys = new Set(
    scopedTasks.map((task) => episodeKey(task.task_id, task.episode_id)),
  );
  const keyRows = scopedTasks.map(({ task_id, episode_id }) => ({ task_id, episode_id }));
  const allDecisions = scopedAgentLoopRows<DecisionRow>(db, "agent_loop_decisions", keyRows);
  const allRuns = scopedAgentLoopRows<RunRow>(db, "agent_loop_runs", keyRows);

  const decisionsByEpisode = new Map<string, DecisionRow[]>();
  for (const decision of allDecisions) {
    const key = episodeKey(decision.task_id, decision.episode_id);
    decisionsByEpisode.set(key, [...(decisionsByEpisode.get(key) ?? []), decision]);
  }
  for (const decisions of decisionsByEpisode.values()) {
    decisions.sort(
      (a, b) => a.occurred_at.localeCompare(b.occurred_at) || a.event_id.localeCompare(b.event_id),
    );
  }
  const runsByEpisode = new Map<string, RunRow[]>();
  for (const run of allRuns) {
    const key = episodeKey(run.task_id, run.episode_id);
    runsByEpisode.set(key, [...(runsByEpisode.get(key) ?? []), run]);
  }
  for (const runs of runsByEpisode.values()) {
    runs.sort((a, b) =>
      (a.started_at ?? a.completed_at ?? "").localeCompare(
        b.started_at ?? b.completed_at ?? "",
      ) || a.run_id.localeCompare(b.run_id),
    );
  }

  // Identity/stage are cohort selectors in the task query. Once selected, the
  // whole episode remains in scope so retries and escalations cannot vanish.
  const scopedKeys = candidateKeys;
  const decisions = allDecisions.filter((row) =>
    scopedKeys.has(episodeKey(row.task_id, row.episode_id)),
  );
  const runs = allRuns.filter((row) => scopedKeys.has(episodeKey(row.task_id, row.episode_id)));
  const evaluations = scopedAgentLoopRows<EvaluationRow>(db, "agent_loop_evaluations", keyRows);
  const outcomes = scopedAgentLoopRows<OutcomeRow>(db, "agent_loop_outcomes", keyRows);

  const evidenceByArm = new Map<string, Acc>();
  const getEvidence = (identity: ArmIdentity): Acc => {
    const found = evidenceByArm.get(identity.arm_id);
    if (found) return found;
    const created = createAcc(identity);
    evidenceByArm.set(identity.arm_id, created);
    return created;
  };
  const attributionByEpisode = new Map<string, EpisodeAttribution>();
  for (const key of scopedKeys) {
    const decision = decisionsByEpisode.get(key)?.[0] ?? null;
    const fallbackRun = runsByEpisode.get(key)?.[0];
    const identity = decision
      ? decisionIdentity(decision)
      : fallbackRun
        ? runIdentity(fallbackRun)
        : null;
    if (identity === null) continue;
    const evidence = getEvidence(identity);
    const mode = decision ? "routed" : "observational";
    if (mode === "routed") {
      evidence.routedEpisodes += 1;
      if (decision && decision.selection_probability !== null) {
        evidence.probabilitySum += decision.selection_probability;
        evidence.probabilityN += 1;
      }
    } else {
      evidence.observationalEpisodes += 1;
    }
    attributionByEpisode.set(key, { evidence, mode, decision });
  }

  const runsById = new Map(runs.map((run) => [run.run_id, run]));
  for (const run of runs) {
    const attribution = attributionByEpisode.get(episodeKey(run.task_id, run.episode_id));
    if (!attribution) continue;
    addRun(attribution.evidence, run);

    const identity = runIdentity(run) ?? {
      arm_id: UNKNOWN_EXECUTION_ARM,
      model: UNKNOWN_EXECUTION_ARM,
      provider: null,
      effort: null,
      agent: null,
      runtime: null,
      scaffold_version: null,
      prompt_profile_version: null,
      tool_profile_version: null,
      policy_version: null,
      billing_plan_id: null,
      billing_mode: null,
    };
    let execution = attribution.evidence.execution.get(identity.arm_id);
    if (!execution) {
      execution = { identity, ...resourceAcc(), finalRuns: 0 };
      attribution.evidence.execution.set(identity.arm_id, execution);
    }
    addRun(execution, run);
  }

  for (const outcome of outcomes) {
    const key = episodeKey(outcome.task_id, outcome.episode_id);
    const attribution = attributionByEpisode.get(key);
    if (!attribution) continue;
    let finalRun = outcome.run_id === null ? undefined : runsById.get(outcome.run_id);
    if (!finalRun) {
      finalRun = [...(runsByEpisode.get(key) ?? [])]
        .filter((run) => run.completed_at !== null)
        .sort((a, b) =>
          (a.completed_at ?? "").localeCompare(b.completed_at ?? "") ||
          a.run_id.localeCompare(b.run_id),
        )
        .at(-1);
    }
    if (finalRun) {
      const finalOwner = attribution.evidence.execution.get(
        finalRun.arm_id ?? UNKNOWN_EXECUTION_ARM,
      );
      if (finalOwner) finalOwner.finalRuns += 1;
    }

    if (outcome.success !== null) {
      attribution.evidence.outcomes += 1;
      if (outcome.success === 1) attribution.evidence.success += 1;
      else {
        attribution.evidence.failure += 1;
        const episodeRuns = runsByEpisode.get(key) ?? [];
        attribution.evidence.failureCharged += episodeRuns.reduce(
          (sum, run) => sum + run.charged_usd,
          0,
        );
        attribution.evidence.failureMarginal += episodeRuns.reduce(
          (sum, run) => sum + run.marginal_usd,
          0,
        );
        attribution.evidence.failureApi += episodeRuns.reduce(
          (sum, run) => sum + run.api_equivalent_usd,
          0,
        );
      }
    }
    const quality = parseQuality(outcome.quality_json);
    if (quality.settled) {
      attribution.evidence.qualityN += 1;
      if (quality.clean) attribution.evidence.qualityClean += 1;
    }
  }

  // First gate observation per episode and stage is the policy's first pass.
  const firstEvaluations = new Map<string, EvaluationRow>();
  for (const evaluation of [...evaluations].sort(
    (a, b) => a.occurred_at.localeCompare(b.occurred_at) || a.event_id.localeCompare(b.event_id),
  )) {
    const key = `${episodeKey(evaluation.task_id, evaluation.episode_id)}\u0000${evaluation.stage ?? ""}`;
    if (!firstEvaluations.has(key)) firstEvaluations.set(key, evaluation);
  }
  for (const evaluation of firstEvaluations.values()) {
    const attribution = attributionByEpisode.get(
      episodeKey(evaluation.task_id, evaluation.episode_id),
    );
    if (!attribution) continue;
    attribution.evidence.evalN += 1;
    if (/^pass(?:ed)?$/i.test(evaluation.verdict)) attribution.evidence.evalPass += 1;
  }

  let arms: ArmEvidence[] = [...evidenceByArm.values()].map((acc) => {
    const episodes = acc.routedEpisodes + acc.observationalEpisodes;
    const cost = (total: number, failure: number): CostEvidence => ({
      total_usd: round(total, 6),
      failure_usd: round(failure, 6),
      per_success_usd: acc.success > 0 ? round(total / acc.success, 6) : null,
    });
    const executionArms = [...acc.execution.values()]
      .map(
        (owner): ExecutionArmEvidence => ({
          ...owner.identity,
          runs: owner.runs,
          completed_runs: owner.completed,
          final_runs: owner.finalRuns,
          tokens: tokenEvidence(owner),
          tool_calls: owner.toolCalls,
          duration_ms: owner.duration,
          costs: {
            charged_usd: round(owner.charged, 6),
            marginal_usd: round(owner.marginal, 6),
            api_equivalent_usd: round(owner.api, 6),
          },
        }),
      )
      .sort((a, b) => b.runs - a.runs || a.arm_id.localeCompare(b.arm_id));
    return {
      ...acc.identity,
      evidence_basis: acc.routedEpisodes > 0 ? "routed" : "observational",
      episodes,
      routed_episodes: acc.routedEpisodes,
      observational_episodes: acc.observationalEpisodes,
      decisions: acc.routedEpisodes,
      mean_selection_probability:
        acc.probabilityN > 0 ? round(acc.probabilitySum / acc.probabilityN) : null,
      runs: acc.runs,
      completed_runs: acc.completed,
      outcomes: acc.outcomes,
      successes: acc.success,
      failures: acc.failure,
      unsettled_episodes: episodes - acc.outcomes,
      success_rate: acc.outcomes > 0 ? round(acc.success / acc.outcomes) : null,
      quality_settled: acc.qualityN,
      quality_clean: acc.qualityClean,
      clean_rate: acc.qualityN > 0 ? round(acc.qualityClean / acc.qualityN) : null,
      first_pass_evaluations: acc.evalN,
      first_pass_passes: acc.evalPass,
      first_pass_rate: acc.evalN > 0 ? round(acc.evalPass / acc.evalN) : null,
      tokens: tokenEvidence(acc),
      tool_calls: acc.toolCalls,
      mean_episode_duration_ms: episodes > 0 ? Math.round(acc.duration / episodes) : null,
      costs: {
        charged: cost(acc.charged, acc.failureCharged),
        marginal: cost(acc.marginal, acc.failureMarginal),
        api_equivalent: cost(acc.api, acc.failureApi),
      },
      execution_arms: executionArms,
      reliable: acc.outcomes >= MIN_RELIABLE_OUTCOMES,
      frontier: { charged: false, marginal: false, api_equivalent: false },
    };
  });

  const chargedFrontier = frontier(arms, "charged");
  const marginalFrontier = frontier(arms, "marginal");
  const apiFrontier = frontier(arms, "api_equivalent");
  arms = arms
    .map((row) => ({
      ...row,
      frontier: {
        charged: chargedFrontier.has(row.arm_id),
        marginal: marginalFrontier.has(row.arm_id),
        api_equivalent: apiFrontier.has(row.arm_id),
      },
    }))
    .sort((a, b) => b.outcomes - a.outcomes || a.arm_id.localeCompare(b.arm_id));

  const scopedTaskRows = scopedTasks.filter((task) =>
    scopedKeys.has(episodeKey(task.task_id, task.episode_id)),
  );
  const times = scopedTaskRows
    .map((task) => task.occurred_at)
    .filter((value): value is string => value !== null)
    .sort();
  return {
    schema_version: AGENT_LOOP_SCHEMA_VERSION,
    generated_at: new Date().toISOString(),
    filters,
    attribution: {
      policy: "initial_route_decision",
      episode_resources: "all_runs_including_retries_and_escalations",
      fallback: "earliest_run_marked_observational",
    },
    minimum_reliable_outcomes: MIN_RELIABLE_OUTCOMES,
    coverage: {
      tasks: scopedTaskRows.length,
      routed_episodes: attributionByEpisode.size
        ? [...attributionByEpisode.values()].filter((item) => item.mode === "routed").length
        : 0,
      observational_episodes: [...attributionByEpisode.values()].filter(
        (item) => item.mode === "observational",
      ).length,
      unattributed_episodes: scopedKeys.size - attributionByEpisode.size,
      decisions: decisions.length,
      runs: runs.length,
      completed_runs: runs.filter((run) => run.completed_event_id !== null).length,
      evaluations: evaluations.length,
      outcomes: outcomes.filter((outcome) => outcome.success !== null).length,
      quality_updates: outcomes.filter((outcome) => outcome.quality_updated_at !== null).length,
      from: times[0] ?? null,
      to: times.at(-1) ?? null,
    },
    frontiers: {
      charged: [...chargedFrontier],
      marginal: [...marginalFrontier],
      api_equivalent: [...apiFrontier],
    },
    arms,
  };
}

/** Build against an existing read transaction for composite dashboard reads. */
export function buildAgentLoopEvidenceSnapshot(
  db: Database.Database,
  filters: EvidenceFilters = {},
) {
  return build(db, filters);
}

/** A read-only, versioned model-routing evidence snapshot over v1 projections. */
export function agentLoopEvidenceSnapshot(filters: EvidenceFilters = {}, dbPath?: string) {
  return withStore((db) => buildAgentLoopEvidenceSnapshot(db, filters), dbPath);
}
