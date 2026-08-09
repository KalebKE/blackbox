import type Database from "better-sqlite3";
import { observationSchema, type AgentLoopObservation } from "./contract";

/** Disposable read models derived only from immutable agent_loop_observations. */

export interface ProjectionCounts {
  tasks: number;
  decisions: number;
  runs: number;
  evaluations: number;
  outcomes: number;
}

type JsonObject = Record<string, unknown>;

function obj(value: unknown): JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : {};
}

function str(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function int(value: unknown): number {
  return Math.max(Math.trunc(num(value)), 0);
}

function json(value: unknown, fallback: unknown = {}): string {
  return JSON.stringify(value ?? fallback);
}

function armOf(payload: JsonObject): JsonObject {
  return obj(payload.arm ?? payload.selected);
}

function ensureTask(db: Database.Database, o: AgentLoopObservation): void {
  db.prepare(
    `INSERT OR IGNORE INTO agent_loop_tasks
       (task_id, episode_id, occurred_at, producer_name, loop_name, loop_version,
        attributes_json, payload_json)
     VALUES (?,?,?,?,?,?,?,?)`,
  ).run(
    o.task_id,
    o.episode_id,
    o.occurred_at,
    o.producer.name,
    o.loop.name,
    o.loop.version,
    json(o.attributes),
    json(o.payload),
  );

  if (o.event_name !== "agent_loop.task.admitted") return;
  const p = obj(o.payload);
  db.prepare(
    `UPDATE agent_loop_tasks SET
       admitted_event_id = ?, occurred_at = ?, producer_name = ?,
       loop_name = ?, loop_version = ?, repo = ?, task_type = ?,
       attributes_json = ?, payload_json = ?
     WHERE task_id = ? AND episode_id = ?`,
  ).run(
    o.event_id,
    o.occurred_at,
    o.producer.name,
    o.loop.name,
    o.loop.version,
    str(p.repo) ??
      str(p.repo_id) ??
      str(o.attributes.repo) ??
      str(o.attributes.repo_id),
    str(p.task_type) ?? str(o.attributes.task_type),
    json(o.attributes),
    json(o.payload),
    o.task_id,
    o.episode_id,
  );
}

function projectDecision(db: Database.Database, o: AgentLoopObservation): void {
  const p = obj(o.payload);
  const selected = obj(p.selected);
  const policy = obj(p.policy);
  db.prepare(
    `INSERT INTO agent_loop_decisions
       (event_id, occurred_at, task_id, episode_id, attempt_id, stage,
        trace_id, span_id, arm_id, model, provider, effort, agent, runtime,
        scaffold_version, prompt_profile_version, tool_profile_version,
        policy_name, policy_version, billing_plan_id, billing_mode,
        selection_probability, candidates_json,
        budgets_json, payload_json)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    o.event_id,
    o.occurred_at,
    o.task_id,
    o.episode_id,
    o.attempt_id ?? null,
    o.stage ?? null,
    o.trace_id ?? null,
    o.span_id ?? null,
    str(selected.arm_id),
    str(selected.model),
    str(selected.provider),
    str(selected.effort),
    str(selected.agent),
    str(selected.runtime),
    str(selected.scaffold_version),
    str(selected.prompt_profile_version),
    str(selected.tool_profile_version),
    str(policy.name),
    str(selected.policy_version) ?? str(policy.version),
    str(selected.billing_plan_id),
    str(selected.billing_mode),
    typeof p.selection_probability === "number" ? p.selection_probability : null,
    json(p.candidates, []),
    json(p.budgets),
    json(o.payload),
  );
  db.prepare(
    `UPDATE agent_loop_tasks SET
       route_event_id = ?, route_arm_id = ?, route_model = ?,
       route_provider = ?, route_runtime = ?, route_stage = ?
     WHERE task_id = ? AND episode_id = ? AND route_event_id IS NULL`,
  ).run(
    o.event_id,
    str(selected.arm_id),
    str(selected.model),
    str(selected.provider),
    str(selected.runtime),
    o.stage ?? null,
    o.task_id,
    o.episode_id,
  );
}

interface RunProjection {
  run_id: string;
  task_id: string;
  episode_id: string;
  attempt_id: string | null;
  stage: string | null;
  trace_id: string | null;
  span_id: string | null;
  started_event_id: string | null;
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
  currency: string | null;
  billing_plan_id: string | null;
  billing_mode: string | null;
  price_book_version: string | null;
  duration_ms: number | null;
  error: string | null;
  payload_json: string;
}

const RUN_COLUMNS = [
  "run_id",
  "task_id",
  "episode_id",
  "attempt_id",
  "stage",
  "trace_id",
  "span_id",
  "started_event_id",
  "completed_event_id",
  "started_at",
  "completed_at",
  "status",
  "arm_id",
  "model",
  "provider",
  "effort",
  "agent",
  "runtime",
  "scaffold_version",
  "prompt_profile_version",
  "tool_profile_version",
  "policy_version",
  "input_tokens",
  "output_tokens",
  "cache_read_tokens",
  "cache_write_tokens",
  "cache_write_1h_tokens",
  "reasoning_tokens",
  "tool_calls",
  "charged_usd",
  "marginal_usd",
  "api_equivalent_usd",
  "currency",
  "billing_plan_id",
  "billing_mode",
  "price_book_version",
  "duration_ms",
  "error",
  "payload_json",
] as const;

function projectRun(db: Database.Database, o: AgentLoopObservation): void {
  const runId = o.run_id as string;
  const existing = db
    .prepare(`SELECT ${RUN_COLUMNS.join(", ")} FROM agent_loop_runs WHERE run_id = ?`)
    .get(runId) as RunProjection | undefined;
  const p = obj(o.payload);
  const arm = armOf(p);
  const usage = obj(p.usage);
  const costs = obj(p.costs);
  const completed = o.event_name === "agent_loop.run.completed";

  const row: RunProjection = {
    run_id: runId,
    task_id: o.task_id,
    episode_id: o.episode_id,
    attempt_id: o.attempt_id ?? existing?.attempt_id ?? null,
    stage: o.stage ?? existing?.stage ?? null,
    trace_id: o.trace_id ?? existing?.trace_id ?? null,
    span_id: o.span_id ?? existing?.span_id ?? null,
    started_event_id: completed ? (existing?.started_event_id ?? null) : o.event_id,
    completed_event_id: completed ? o.event_id : (existing?.completed_event_id ?? null),
    started_at: completed ? (existing?.started_at ?? null) : o.occurred_at,
    completed_at: completed ? o.occurred_at : (existing?.completed_at ?? null),
    status: completed
      ? (str(p.status) ?? existing?.status ?? "completed")
      : existing?.completed_event_id
        ? existing.status
        : (str(p.status) ?? existing?.status ?? "running"),
    arm_id: str(arm.arm_id) ?? existing?.arm_id ?? null,
    model: str(arm.model) ?? existing?.model ?? null,
    provider: str(arm.provider) ?? existing?.provider ?? null,
    effort: str(arm.effort) ?? existing?.effort ?? null,
    agent: str(arm.agent) ?? existing?.agent ?? null,
    runtime: str(arm.runtime) ?? existing?.runtime ?? null,
    scaffold_version: str(arm.scaffold_version) ?? existing?.scaffold_version ?? null,
    prompt_profile_version:
      str(arm.prompt_profile_version) ?? existing?.prompt_profile_version ?? null,
    tool_profile_version: str(arm.tool_profile_version) ?? existing?.tool_profile_version ?? null,
    policy_version: str(arm.policy_version) ?? existing?.policy_version ?? null,
    input_tokens: completed ? int(usage.input_tokens) : (existing?.input_tokens ?? 0),
    output_tokens: completed ? int(usage.output_tokens) : (existing?.output_tokens ?? 0),
    cache_read_tokens: completed
      ? int(usage.cache_read_tokens)
      : (existing?.cache_read_tokens ?? 0),
    cache_write_tokens: completed
      ? int(usage.cache_write_tokens)
      : (existing?.cache_write_tokens ?? 0),
    cache_write_1h_tokens: completed
      ? int(usage.cache_write_1h_tokens)
      : (existing?.cache_write_1h_tokens ?? 0),
    reasoning_tokens: completed ? int(usage.reasoning_tokens) : (existing?.reasoning_tokens ?? 0),
    tool_calls: completed ? int(usage.tool_calls) : (existing?.tool_calls ?? 0),
    charged_usd: completed ? num(costs.charged_usd) : (existing?.charged_usd ?? 0),
    marginal_usd: completed ? num(costs.marginal_usd) : (existing?.marginal_usd ?? 0),
    api_equivalent_usd: completed
      ? num(costs.api_equivalent_usd)
      : (existing?.api_equivalent_usd ?? 0),
    currency: str(costs.currency) ?? existing?.currency ?? null,
    billing_plan_id: str(costs.billing_plan_id) ?? existing?.billing_plan_id ?? null,
    billing_mode: str(costs.billing_mode) ?? existing?.billing_mode ?? null,
    price_book_version:
      str(costs.price_book_version) ?? existing?.price_book_version ?? null,
    duration_ms:
      completed && typeof p.duration_ms === "number"
        ? Math.max(Math.trunc(p.duration_ms), 0)
        : (existing?.duration_ms ?? null),
    error: typeof p.error === "string" ? p.error : (existing?.error ?? null),
    payload_json:
      completed || !existing?.completed_event_id ? json(o.payload) : existing.payload_json,
  };

  db.prepare(
    `INSERT OR REPLACE INTO agent_loop_runs
       (${RUN_COLUMNS.join(", ")})
     VALUES (${RUN_COLUMNS.map((c) => `@${c}`).join(", ")})`,
  ).run(row);
  db.prepare(
    `UPDATE agent_loop_tasks SET
       fallback_run_id = COALESCE(fallback_run_id, @run_id),
       fallback_arm_id = COALESCE(@arm_id, fallback_arm_id),
       fallback_model = COALESCE(@model, fallback_model),
       fallback_provider = COALESCE(@provider, fallback_provider),
       fallback_runtime = COALESCE(@runtime, fallback_runtime),
       fallback_stage = COALESCE(@stage, fallback_stage)
     WHERE task_id = @task_id AND episode_id = @episode_id
       AND (fallback_run_id IS NULL OR fallback_run_id = @run_id)`,
  ).run(row);
}

function projectEvaluation(db: Database.Database, o: AgentLoopObservation): void {
  const p = obj(o.payload);
  const evaluator = obj(p.evaluator);
  db.prepare(
    `INSERT INTO agent_loop_evaluations
       (event_id, occurred_at, task_id, episode_id, attempt_id, run_id,
        stage, verdict, score, evaluator_name, evaluator_version,
        metrics_json, payload_json)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    o.event_id,
    o.occurred_at,
    o.task_id,
    o.episode_id,
    o.attempt_id ?? null,
    o.run_id ?? null,
    o.stage ?? null,
    str(p.verdict),
    typeof p.score === "number" ? p.score : null,
    str(evaluator.name),
    str(evaluator.version),
    json(p.metrics),
    json(o.payload),
  );
}

interface OutcomeProjection {
  task_id: string;
  episode_id: string;
  completion_event_id: string | null;
  quality_event_id: string | null;
  run_id: string | null;
  status: string | null;
  success: number | null;
  delivered_ref: string | null;
  merge_sha: string | null;
  completed_at: string | null;
  quality_updated_at: string | null;
  quality_json: string;
  payload_json: string;
}

function projectOutcome(db: Database.Database, o: AgentLoopObservation): void {
  const p = obj(o.payload);
  const existing = db
    .prepare(
      `SELECT task_id, episode_id, completion_event_id, quality_event_id,
              run_id, status, success, delivered_ref, merge_sha, completed_at,
              quality_updated_at, quality_json, payload_json
       FROM agent_loop_outcomes WHERE task_id = ? AND episode_id = ?`,
    )
    .get(o.task_id, o.episode_id) as OutcomeProjection | undefined;
  const completed = o.event_name === "agent_loop.task.completed";
  const quality = o.event_name === "agent_loop.quality.updated";
  const row: OutcomeProjection = {
    task_id: o.task_id,
    episode_id: o.episode_id,
    completion_event_id: completed ? o.event_id : (existing?.completion_event_id ?? null),
    quality_event_id: quality ? o.event_id : (existing?.quality_event_id ?? null),
    run_id: o.run_id ?? existing?.run_id ?? null,
    status: completed ? str(p.status) : (existing?.status ?? null),
    success:
      completed && typeof p.success === "boolean"
        ? p.success
          ? 1
          : 0
        : (existing?.success ?? null),
    delivered_ref: completed ? str(p.delivered_ref) : (existing?.delivered_ref ?? null),
    merge_sha: completed ? str(p.merge_sha) : (existing?.merge_sha ?? null),
    completed_at: completed ? o.occurred_at : (existing?.completed_at ?? null),
    quality_updated_at: quality ? o.occurred_at : (existing?.quality_updated_at ?? null),
    quality_json: quality ? json(p.quality ?? p.metrics ?? p) : (existing?.quality_json ?? "{}"),
    payload_json: completed ? json(o.payload) : (existing?.payload_json ?? "{}"),
  };
  db.prepare(
    `INSERT OR REPLACE INTO agent_loop_outcomes
       (task_id, episode_id, completion_event_id, quality_event_id, run_id,
        status, success, delivered_ref, merge_sha, completed_at,
        quality_updated_at, quality_json, payload_json)
     VALUES (@task_id, @episode_id, @completion_event_id, @quality_event_id,
             @run_id, @status, @success, @delivered_ref, @merge_sha,
             @completed_at, @quality_updated_at, @quality_json, @payload_json)`,
  ).run(row);
}

function counts(db: Database.Database): ProjectionCounts {
  const n = (table: string): number =>
    (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  return {
    tasks: n("agent_loop_tasks"),
    decisions: n("agent_loop_decisions"),
    runs: n("agent_loop_runs"),
    evaluations: n("agent_loop_evaluations"),
    outcomes: n("agent_loop_outcomes"),
  };
}

function rebuildHealth(db: Database.Database): void {
  db.exec(`
    DELETE FROM agent_loop_event_health;
    INSERT INTO agent_loop_event_health
      (event_name, observations, latest_occurred_at, latest_received_at)
    SELECT event_name, COUNT(*), MAX(occurred_at), MAX(received_at)
    FROM agent_loop_observations GROUP BY event_name;
    INSERT OR REPLACE INTO agent_loop_projection_health
      (singleton, runs_missing_arm_identity, decisions_missing_propensity,
       legacy_identity_decisions, legacy_identity_runs, updated_at)
    SELECT 1,
      (SELECT COUNT(*) FROM agent_loop_runs
       WHERE arm_id IS NULL OR model IS NULL OR TRIM(arm_id) = '' OR TRIM(model) = ''),
      (SELECT COUNT(*) FROM agent_loop_decisions WHERE selection_probability IS NULL),
      (SELECT COUNT(*) FROM agent_loop_decisions
       WHERE LOWER(TRIM(arm_id)) IN ('', 'nil', 'null', 'unknown')
          OR LOWER(TRIM(model)) IN ('', 'nil', 'null', 'unknown')),
      (SELECT COUNT(*) FROM agent_loop_runs
       WHERE arm_id IS NULL OR model IS NULL
          OR LOWER(TRIM(COALESCE(arm_id, ''))) IN ('', 'nil', 'null', 'unknown')
          OR LOWER(TRIM(COALESCE(model, ''))) IN ('', 'nil', 'null', 'unknown')),
      STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now');
  `);
}

function rebuild(db: Database.Database): ProjectionCounts {
  db.exec(`
    DELETE FROM agent_loop_tasks;
    DELETE FROM agent_loop_decisions;
    DELETE FROM agent_loop_runs;
    DELETE FROM agent_loop_evaluations;
    DELETE FROM agent_loop_outcomes;
  `);
  const rows = db
    .prepare(
      `SELECT envelope_json FROM agent_loop_observations
       ORDER BY occurred_at, event_id`,
    )
    .all() as { envelope_json: string }[];

  for (const row of rows) {
    let raw: unknown;
    try {
      raw = JSON.parse(row.envelope_json);
    } catch {
      continue;
    }
    const parsed = observationSchema.safeParse(raw);
    if (!parsed.success) continue;
    const o = parsed.data;
    ensureTask(db, o);
    if (o.event_name === "agent_loop.route.decided") projectDecision(db, o);
    else if (
      o.event_name === "agent_loop.run.started" ||
      o.event_name === "agent_loop.run.completed"
    )
      projectRun(db, o);
    else if (o.event_name === "agent_loop.evaluation.recorded") projectEvaluation(db, o);
    else if (
      o.event_name === "agent_loop.task.completed" ||
      o.event_name === "agent_loop.quality.updated"
    )
      projectOutcome(db, o);
  }
  rebuildHealth(db);
  return counts(db);
}

/** Drop and deterministically recreate every read model from immutable raw facts. */
export function rebuildAgentLoopProjections(db: Database.Database): ProjectionCounts {
  if (db.inTransaction) return rebuild(db);
  return db.transaction(() => rebuild(db))();
}
