import { crew, paths, realOrSelf } from "./config";
import { withEventsDb } from "./db";

/**
 * Read side of the Skeleton Crew DESKTOP server's store — the default
 * `events.db` since the legacy pipeline (Stations, `node_executions`,
 * `terminal_reached`) was retired on 2026-11-28. Workflow state lives in
 * namespaced `workflow_*` events in `work_item_events`:
 *
 *  - `_workflow_catalog` / `workflow_terminal_saved` — one small record per
 *    agent-session save: kind (`workflow_agent` | `agent` | `shell`), role
 *    (`captain`), run / execution / node, repo, selected route, the native
 *    model session id, workspace path, status and outcome.
 *  - `workflow_run:<id>` / `workflow_state_snapshot` — the run's full state:
 *    executions, node states with outputs, review history, effective graph.
 *    Snapshots are megabytes each and the store is tens of GB, so only the
 *    LATEST snapshot per run is read and only named fields are extracted
 *    inside SQLite — no snapshot payload is ever returned to JS.
 *
 * Opened read-only; every reader degrades to empty when the store is absent.
 * The shapes mirror crew's own projections (`Crew.Workflows.DeliveryEvidence`,
 * `Crew.Workflows.RunReport`) without depending on them.
 */

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const PR_URL = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)$/;

export type DesktopLane = "pipeline" | "oversight" | "interactive";

export interface WorkflowTerminal {
  id: string;
  kind: string | null;
  role: string | null;
  run_id: string | null;
  execution_id: string | null;
  node_id: string | null;
  repo_id: string | null;
  agent: string | null;
  model: string | null;
  model_session_id: string | null;
  workspace_path: string | null;
  status: string | null;
  outcome: string | null;
  created_at: string | null;
}

/** The fleet lane a terminal's session belongs to. */
export function terminalLane(t: Pick<WorkflowTerminal, "kind" | "role">): DesktopLane {
  if (t.kind === "workflow_agent") return "pipeline";
  if (t.kind === "agent" && t.role === "captain") return "oversight";
  return "interactive";
}

/**
 * Every terminal, folded to one record per terminal id. A terminal is saved
 * several times (running → completed → exited) and later saves can omit a
 * field an earlier one carried (the outcome rides on `completed`), so later
 * NON-NULL values win field by field.
 */
export function workflowTerminals(dbPath?: string): WorkflowTerminal[] {
  try {
    return withEventsDb((db) => {
      const rows = db
        .prepare(
          `SELECT json_extract(payload_json, '$.id') AS id,
                  json_extract(payload_json, '$.kind') AS kind,
                  json_extract(payload_json, '$.role') AS role,
                  json_extract(payload_json, '$.run_id') AS run_id,
                  json_extract(payload_json, '$.execution_id') AS execution_id,
                  json_extract(payload_json, '$.node_id') AS node_id,
                  json_extract(payload_json, '$.repo_id') AS repo_id,
                  COALESCE(json_extract(payload_json, '$.selection.agent'), json_extract(payload_json, '$.agent')) AS agent,
                  COALESCE(json_extract(payload_json, '$.selection.model'), json_extract(payload_json, '$.model')) AS model,
                  json_extract(payload_json, '$.model_session_id') AS model_session_id,
                  json_extract(payload_json, '$.workspace_path') AS workspace_path,
                  json_extract(payload_json, '$.status') AS status,
                  json_extract(payload_json, '$.outcome') AS outcome,
                  json_extract(payload_json, '$.created_at') AS created_at
             FROM work_item_events
            WHERE work_item_id = '_workflow_catalog' AND event_type = 'workflow_terminal_saved'
            ORDER BY id`,
        )
        .all() as WorkflowTerminal[];
      const byId = new Map<string, WorkflowTerminal>();
      for (const row of rows) {
        if (typeof row.id !== "string") continue;
        const prior = byId.get(row.id);
        if (!prior) {
          byId.set(row.id, { ...row });
          continue;
        }
        for (const [k, v] of Object.entries(row) as [keyof WorkflowTerminal, string | null][]) {
          if (v !== null) (prior as unknown as Record<string, string | null>)[k] = v;
        }
      }
      return [...byId.values()];
    }, dbPath);
  } catch {
    return [];
  }
}

export interface WorkflowExecution {
  execution_id: string;
  node_id: string | null;
  status: string | null;
  created_at: string | null;
  /** The model the provider reported for this execution, else the route's. */
  model: string | null;
  agent: string | null;
  native_session_id: string | null;
  workspace_path: string | null;
}

export interface WorkflowPullRequest {
  number: number;
  url: string | null;
  /** `owner/name` from the PR URL. */
  repository: string | null;
  head_sha: string | null;
}

export interface WorkflowMerge {
  pr_number: number | null;
  commit_sha: string;
  head_sha: string | null;
  merged_at: string | null;
}

export interface WorkflowRun {
  run_id: string;
  repo_id: string | null;
  workflow_id: string | null;
  revision: string | null;
  status: string | null;
  created_at: string | null;
  updated_at: string | null;
  /** Latest passed `open_pr` action with a PR number and head. */
  pull_request: WorkflowPullRequest | null;
  /** Latest passed `enqueue_merge` action whose receipt says merged. */
  merge: WorkflowMerge | null;
  /** Final state of the run's `pr_repair` (CI) node: passed | failed | null. */
  ci: "passed" | "failed" | null;
  executions: WorkflowExecution[];
  /** Review-gate verdicts in order (`review_history`). */
  reviews: { node_id: string; iteration: number | null; decision: string | null }[];
}

const LATEST = `WITH latest AS (
  SELECT work_item_id AS run_key, MAX(id) AS id
    FROM work_item_events
   WHERE event_type = 'workflow_state_snapshot' AND work_item_id LIKE 'workflow_run:%'
   GROUP BY work_item_id
)`;
// 'workflow_run:' is 13 characters.
const RUN_ID = "substr(l.run_key, 14)";

function positiveInt(...values: unknown[]): number | null {
  for (const v of values) if (typeof v === "number" && Number.isInteger(v) && v > 0) return v;
  return null;
}

function withoutRunId<T extends { run_id: string }>(row: T): Omit<T, "run_id"> {
  const copy: Partial<T> = { ...row };
  delete copy.run_id;
  return copy as Omit<T, "run_id">;
}

function sha(v: unknown): string | null {
  return typeof v === "string" && SHA.test(v) ? v : null;
}

interface NodeRow {
  run_id: string;
  node_id: string;
  status: string | null;
  completed_at: string | null;
  pr_number: unknown;
  pull_request: unknown;
  outside_pr_number: unknown;
  pr_url: string | null;
  head_sha: string | null;
  merged: number | null;
  merge_commit_sha: string | null;
  merged_head_sha: string | null;
  merged_at: string | null;
}

/**
 * Every workflow run's identity, delivery evidence, executions and review
 * verdicts, from its latest state snapshot.
 */
export function workflowRuns(dbPath?: string): WorkflowRun[] {
  try {
    return withEventsDb((db) => {
      const headers = db
        .prepare(
          `${LATEST}
           SELECT ${RUN_ID} AS run_id,
                  json_extract(e.payload_json, '$.state.status') AS status,
                  COALESCE(json_extract(e.payload_json, '$.state.repo_id'),
                           json_extract(e.payload_json, '$.state.input.repo_id'),
                           json_extract(e.payload_json, '$.state.task_workspace.repo_id')) AS repo_id,
                  json_extract(e.payload_json, '$.state.workflow_id') AS workflow_id,
                  json_extract(e.payload_json, '$.state.revision') AS revision,
                  json_extract(e.payload_json, '$.state.created_at') AS created_at,
                  COALESCE(json_extract(e.payload_json, '$.state.updated_at'), e.created_at) AS updated_at
             FROM latest l JOIN work_item_events e ON e.id = l.id`,
        )
        .all() as Omit<WorkflowRun, "pull_request" | "merge" | "ci" | "executions" | "reviews">[];

      const graph = db
        .prepare(
          `${LATEST}
           SELECT ${RUN_ID} AS run_id,
                  json_extract(g.value, '$.id') AS node_id,
                  json_extract(g.value, '$.type') AS type,
                  COALESCE(json_extract(g.value, '$.action.type'),
                           CASE WHEN json_type(g.value, '$.action') = 'text' THEN json_extract(g.value, '$.action') END) AS action
             FROM latest l JOIN work_item_events e ON e.id = l.id,
                  json_each(COALESCE(json_extract(e.payload_json, '$.state.effective_graph.nodes'),
                                     json_extract(e.payload_json, '$.state.definition.nodes'))) g`,
        )
        .all() as { run_id: string; node_id: string | null; type: string | null; action: string | null }[];

      const nodes = db
        .prepare(
          `${LATEST}
           SELECT ${RUN_ID} AS run_id, n.key AS node_id,
                  json_extract(n.value, '$.status') AS status,
                  json_extract(n.value, '$.completed_at') AS completed_at,
                  json_extract(n.value, '$.outputs.pr_number') AS pr_number,
                  CASE WHEN json_type(n.value, '$.outputs.pull_request') = 'integer'
                       THEN json_extract(n.value, '$.outputs.pull_request') END AS pull_request,
                  json_extract(n.value, '$.outputs.merged_outside_run.pull_request_number') AS outside_pr_number,
                  json_extract(n.value, '$.outputs.pr_url') AS pr_url,
                  json_extract(n.value, '$.outputs.head_sha') AS head_sha,
                  json_extract(n.value, '$.outputs.merged') AS merged,
                  COALESCE(json_extract(n.value, '$.outputs.merge_commit_sha'),
                           json_extract(n.value, '$.outputs.merge_commit')) AS merge_commit_sha,
                  json_extract(n.value, '$.outputs.merged_head_sha') AS merged_head_sha,
                  json_extract(n.value, '$.outputs.merged_at') AS merged_at
             FROM latest l JOIN work_item_events e ON e.id = l.id,
                  json_each(e.payload_json, '$.state.nodes') n`,
        )
        .all() as NodeRow[];

      const executions = db
        .prepare(
          `${LATEST}
           SELECT ${RUN_ID} AS run_id, x.key AS execution_id,
                  json_extract(x.value, '$.node_id') AS node_id,
                  json_extract(x.value, '$.status') AS status,
                  json_extract(x.value, '$.created_at') AS created_at,
                  COALESCE(json_extract(x.value, '$.result.usage.model'),
                           json_extract(x.value, '$.usage.model'),
                           json_extract(x.value, '$.selection.model'),
                           json_extract(x.value, '$.model.model')) AS model,
                  COALESCE(json_extract(x.value, '$.selection.agent'),
                           json_extract(x.value, '$.model.agent')) AS agent,
                  COALESCE(json_extract(x.value, '$.result.native_session_id'),
                           json_extract(x.value, '$.native_session_id')) AS native_session_id,
                  json_extract(x.value, '$.workspace_path') AS workspace_path
             FROM latest l JOIN work_item_events e ON e.id = l.id,
                  json_each(e.payload_json, '$.state.executions') x`,
        )
        .all() as (WorkflowExecution & { run_id: string })[];

      const reviews = db
        .prepare(
          `${LATEST}
           SELECT ${RUN_ID} AS run_id, h.key AS node_id,
                  json_extract(r.value, '$.iteration') AS iteration,
                  json_extract(r.value, '$.receipt.decision') AS decision
             FROM latest l JOIN work_item_events e ON e.id = l.id,
                  json_each(e.payload_json, '$.state.review_history') h,
                  json_each(h.value) r`,
        )
        .all() as { run_id: string; node_id: string; iteration: number | null; decision: string | null }[];

      const kinds = new Map<string, { type: string | null; action: string | null }>();
      for (const g of graph) if (g.node_id) kinds.set(`${g.run_id}\u0000${g.node_id}`, g);
      const group = <T extends { run_id: string }>(rows: T[]): Map<string, T[]> => {
        const out = new Map<string, T[]>();
        for (const r of rows) out.set(r.run_id, [...(out.get(r.run_id) ?? []), r]);
        return out;
      };
      const nodesByRun = group(nodes), execsByRun = group(executions), reviewsByRun = group(reviews);

      return headers.map((h) => {
        const states = (nodesByRun.get(h.run_id) ?? []).map((n) => ({
          ...n,
          ...(kinds.get(`${h.run_id}\u0000${n.node_id}`) ?? { type: null, action: null }),
        }));
        const latestPassed = (action: string) =>
          states
            .filter((n) => n.action === action && n.status === "passed")
            .sort((a, b) => (b.completed_at ?? "").localeCompare(a.completed_at ?? "") || b.node_id.localeCompare(a.node_id));

        let pull_request: WorkflowPullRequest | null = null;
        for (const n of latestPassed("open_pr")) {
          const number = positiveInt(n.pr_number, n.pull_request);
          if (number === null || sha(n.head_sha) === null) continue;
          const url = typeof n.pr_url === "string" && PR_URL.test(n.pr_url) ? n.pr_url : null;
          const m = url ? PR_URL.exec(url) : null;
          pull_request = {
            number,
            url: m && Number(m[2]) === number ? url : null,
            repository: m && Number(m[2]) === number ? m[1] : null,
            head_sha: sha(n.head_sha),
          };
          break;
        }

        let merge: WorkflowMerge | null = null;
        for (const n of latestPassed("enqueue_merge")) {
          const commit = sha(n.merge_commit_sha);
          if (n.merged !== 1 || commit === null) continue;
          merge = {
            pr_number: positiveInt(n.pr_number, n.pull_request, n.outside_pr_number) ?? pull_request?.number ?? null,
            commit_sha: commit,
            head_sha: sha(n.merged_head_sha) ?? sha(n.head_sha),
            merged_at: typeof n.merged_at === "string" && !Number.isNaN(Date.parse(n.merged_at)) ? n.merged_at : null,
          };
          break;
        }

        const repairs = states.filter((n) => n.type === "pr_repair");
        const ci = repairs.some((n) => n.status === "passed")
          ? "passed"
          : repairs.some((n) => n.status === "failed")
            ? "failed"
            : null;

        return {
          ...h,
          pull_request,
          merge,
          ci,
          executions: (execsByRun.get(h.run_id) ?? [])
            .map(withoutRunId)
            .sort((a, b) => (a.created_at ?? "").localeCompare(b.created_at ?? "")),
          reviews: (reviewsByRun.get(h.run_id) ?? []).map(withoutRunId),
        };
      });
    }, dbPath);
  } catch {
    return [];
  }
}

// -------------------------------------------------------------------
// Placement: which lane / run / repo a transcript cwd belongs to
// -------------------------------------------------------------------

export interface DesktopPlacement {
  lane: DesktopLane;
  run_id: string | null;
  repo_id: string | null;
  /** The worktrees/<dir> component — the repo checkout's directory name. */
  dir: string | null;
}

interface Located {
  area: "worktrees" | "agents";
  /** `<dir>/<workspace>` relative to the worktrees root, when present. */
  key: string | null;
  dir: string | null;
  workspace: string | null;
}

// realpath per root, not per transcript line: classification runs per usage row.
const resolvedRoots = new Map<string, string>();
function aliases(root: string): Set<string> {
  let real = resolvedRoots.get(root);
  if (real === undefined) {
    real = realOrSelf(root);
    resolvedRoots.set(root, real);
  }
  return new Set([root, real]);
}

/** Locate a path under the desktop profile's worktrees/ or agents/ root. */
export function locateDesktopPath(p: string): Located | null {
  const c = crew();
  for (const [area, root] of [
    ["worktrees", c.desktopWorktrees],
    ["agents", c.desktopAgents],
  ] as const) {
    for (const prefix of aliases(root)) {
      if (p !== prefix && !p.startsWith(prefix + "/")) continue;
      const parts = p.slice(prefix.length + 1).split("/").filter(Boolean);
      const dir = parts[0] ?? null;
      const workspace = parts[1] ?? null;
      return { area, key: dir && workspace ? `${dir}/${workspace}` : null, dir, workspace };
    }
  }
  return null;
}

interface WorkspaceFacts {
  lanes: Set<DesktopLane>;
  runs: Set<string>;
  repos: Set<string>;
}

interface TerminalIndex {
  dbPath: string;
  loadedAt: number;
  bySession: Map<string, DesktopPlacement | null>; // null = ambiguous
  byWorkspace: Map<string, WorkspaceFacts>;
}

let index: TerminalIndex | null = null;
const RELOAD_AFTER_MS = 60_000;

/** Tests only. */
export function clearWorkflowCache(): void {
  index = null;
  resolvedRoots.clear();
}

function single<T>(set: Set<T>): T | null {
  return set.size === 1 ? [...set][0] : null;
}

function buildIndex(dbPath: string): TerminalIndex {
  const bySession = new Map<string, DesktopPlacement | null>();
  const byWorkspace = new Map<string, WorkspaceFacts>();
  for (const t of workflowTerminals(dbPath)) {
    const lane = terminalLane(t);
    const at = t.workspace_path ? locateDesktopPath(t.workspace_path) : null;
    if (at?.key) {
      const facts = byWorkspace.get(at.key) ?? { lanes: new Set(), runs: new Set(), repos: new Set() };
      facts.lanes.add(lane);
      if (lane === "pipeline" && t.run_id) facts.runs.add(t.run_id);
      if (t.repo_id) facts.repos.add(t.repo_id);
      byWorkspace.set(at.key, facts);
    }
    if (t.model_session_id) {
      const placed: DesktopPlacement = {
        lane,
        run_id: lane === "pipeline" ? t.run_id : null,
        repo_id: t.repo_id,
        dir: at?.dir ?? null,
      };
      const prior = bySession.get(t.model_session_id);
      if (prior === undefined) bySession.set(t.model_session_id, placed);
      else if (prior !== null && (prior.lane !== placed.lane || prior.run_id !== placed.run_id)) {
        bySession.set(t.model_session_id, null);
      }
    }
  }
  return { dbPath, loadedAt: Date.now(), bySession, byWorkspace };
}

function terminalIndex(dbPath: string, stale: boolean): TerminalIndex {
  if (index === null || index.dbPath !== dbPath || (stale && Date.now() - index.loadedAt > RELOAD_AFTER_MS)) {
    index = buildIndex(dbPath);
  }
  return index;
}

/**
 * Place a transcript cwd that lies under the desktop profile, or null when
 * it does not. Evidence, strongest first:
 *  1. the native session id a terminal recorded (exact: a task workspace is
 *     shared by its Captain and by workflow agents, so only the session
 *     tells them apart);
 *  2. the terminals that ran in that workspace — one lane, and for
 *     pipeline work exactly one run;
 *  3. the workspace name: `workflow-*` is an execution workspace (pipeline),
 *     `task-*` a task workspace, whose own sessions are the Captain's.
 * `agents/` holds diagnosis and other oversight one-shots.
 * The index is cached per process and reloaded (at most once a minute) when
 * a workspace or session it has not seen turns up.
 */
export function desktopPlacement(
  cwd: string,
  sessionId?: string | null,
  dbPath: string = paths.eventsDb(),
): DesktopPlacement | null {
  const at = locateDesktopPath(cwd);
  if (at === null) return null;
  if (at.area === "agents") return { lane: "oversight", run_id: null, repo_id: null, dir: null };

  const lookup = (idx: TerminalIndex) => ({
    session: sessionId ? idx.bySession.get(sessionId) : undefined,
    facts: at.key ? idx.byWorkspace.get(at.key) : undefined,
  });
  let found = lookup(terminalIndex(dbPath, false));
  if (found.session === undefined && found.facts === undefined) found = lookup(terminalIndex(dbPath, true));

  if (found.session) return { ...found.session, dir: at.dir };
  const facts = found.facts;
  if (facts) {
    // A Captain's task workspace is oversight unless the session proved
    // otherwise above; otherwise any workflow agent makes it pipeline work.
    const lane: DesktopLane = facts.lanes.has("oversight")
      ? "oversight"
      : facts.lanes.has("pipeline")
        ? "pipeline"
        : "interactive";
    return { lane, run_id: lane === "pipeline" ? single(facts.runs) : null, repo_id: single(facts.repos), dir: at.dir };
  }
  const lane: DesktopLane = at.workspace?.startsWith("task-")
    ? "oversight"
    : at.workspace?.startsWith("workflow-") || at.workspace === null
      ? "pipeline"
      : "interactive";
  return { lane, run_id: null, repo_id: null, dir: at.dir };
}
