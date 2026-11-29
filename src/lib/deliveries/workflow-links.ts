import { crew, realOrSelf } from "../config";
import {
  locateDesktopPath,
  terminalLane,
  workflowRuns,
  workflowTerminals,
  type DesktopLane,
} from "../crew-workflows";
import { withStore } from "../store";
import { addLinks } from "./ledger";
import type { DeliveryLink } from "./types";

/**
 * Attribute desktop Skeleton Crew workflow sessions to the pull request their
 * run delivered, as `session` links (source_key `[source, session_id]`).
 *
 * The run's own record is the evidence: its passed `open_pr` action names the
 * PR (repository + number), and its terminals / executions name the native
 * model sessions that did the work. A usage session is linked when
 *  - a terminal or execution recorded its native session id, or
 *  - it ran in a workspace only that one run's workflow agents used (codex
 *    terminals carry no session id; a task workspace a Captain shares is
 *    never enough on its own),
 * and only when that resolves to exactly ONE run whose PR blackbox has
 * synced. A session already linked to a different PR is left alone: link
 * uncertainty must stay unallocated, never become a split.
 */

export interface WorkflowLinkSummary {
  runs: number;
  runs_with_pr: number;
  runs_with_synced_pr: number;
  sessions_matched: number;
  sessions_ambiguous: number;
  links_existing: number;
  links_new: number;
  links_conflicting: number;
}

export interface WorkflowLinkPlan {
  links: DeliveryLink[];
  summary: WorkflowLinkSummary;
}

interface WorkspaceRuns {
  lanes: Set<DesktopLane>;
  runs: Set<string>;
}

function add<K, V>(map: Map<K, Set<V>>, key: K, value: V): void {
  const set = map.get(key) ?? new Set<V>();
  set.add(value);
  map.set(key, set);
}

export function planWorkflowSessionLinks(opts: { eventsDbPath?: string; storePath?: string } = {}): WorkflowLinkPlan {
  const runs = workflowRuns(opts.eventsDbPath);
  const terminals = workflowTerminals(opts.eventsDbPath);

  const nativeRuns = new Map<string, Set<string>>();
  const workspaces = new Map<string, WorkspaceRuns>();
  const noteWorkspace = (p: string | null, lane: DesktopLane, run: string | null) => {
    const key = p ? locateDesktopPath(p)?.key : null;
    if (!key) return;
    const w = workspaces.get(key) ?? { lanes: new Set(), runs: new Set() };
    w.lanes.add(lane);
    if (run) w.runs.add(run);
    workspaces.set(key, w);
  };
  for (const t of terminals) {
    const lane = terminalLane(t);
    noteWorkspace(t.workspace_path, lane, lane === "pipeline" ? t.run_id : null);
    if (lane === "pipeline" && t.run_id && t.model_session_id) add(nativeRuns, t.model_session_id, t.run_id);
  }
  for (const run of runs) {
    for (const x of run.executions) {
      noteWorkspace(x.workspace_path, "pipeline", run.run_id);
      if (x.native_session_id) add(nativeRuns, x.native_session_id, run.run_id);
    }
  }

  return withStore((db) => {
    const deliveries = new Map(
      (db.prepare("SELECT id, lower(repo) AS repo, number FROM deliveries").all() as { id: string; repo: string; number: number }[])
        .map((d) => [`${d.repo}#${d.number}`, d.id]),
    );
    const runDelivery = new Map<string, string>();
    let withPr = 0;
    for (const run of runs) {
      const pr = run.pull_request;
      if (!pr) continue;
      withPr += 1;
      const id = pr.repository ? deliveries.get(`${pr.repository.toLowerCase()}#${pr.number}`) : undefined;
      if (id) runDelivery.set(run.run_id, id);
    }

    // Usage sessions that can be placed: by recorded native id, or by cwd.
    const sessionRuns = new Map<string, Set<string>>(); // JSON [source, session_id] -> runs
    const exact = new Set<string>();
    if (nativeRuns.size > 0) {
      const rows = db
        .prepare("SELECT DISTINCT source, session_id FROM usage_events WHERE session_id IN (SELECT value FROM json_each(?))")
        .all(JSON.stringify([...nativeRuns.keys()])) as { source: string; session_id: string }[];
      for (const r of rows) {
        const key = JSON.stringify([r.source, r.session_id]);
        exact.add(key);
        for (const run of nativeRuns.get(r.session_id) ?? []) add(sessionRuns, key, run);
      }
    }
    const root = crew().desktopWorktrees;
    for (const prefix of new Set([root, realOrSelf(root)])) {
      const rows = db
        .prepare(
          "SELECT DISTINCT source, session_id, cwd FROM usage_events WHERE session_id IS NOT NULL AND substr(cwd, 1, ?) = ?",
        )
        .all(prefix.length + 1, prefix + "/") as { source: string; session_id: string; cwd: string }[];
      for (const r of rows) {
        const key = JSON.stringify([r.source, r.session_id]);
        if (exact.has(key)) continue; // the recorded id outranks where it ran
        const at = locateDesktopPath(r.cwd);
        const w = at?.key ? workspaces.get(at.key) : undefined;
        if (!w || w.lanes.size !== 1 || !w.lanes.has("pipeline") || w.runs.size !== 1) continue;
        add(sessionRuns, key, [...w.runs][0]);
      }
    }

    const wanted: DeliveryLink[] = [];
    let ambiguous = 0;
    for (const [key, set] of sessionRuns) {
      const targets = new Set([...set].map((run) => runDelivery.get(run)).filter((id): id is string => !!id));
      if (set.size > 1 || targets.size > 1) {
        ambiguous += 1;
        continue;
      }
      if (targets.size === 1) wanted.push({ kind: "session", source_key: key, delivery_id: [...targets][0] });
    }

    const existing = new Map<string, Set<string>>();
    if (wanted.length > 0) {
      const rows = db
        .prepare("SELECT source_key, delivery_id FROM delivery_links WHERE kind = 'session' AND source_key IN (SELECT value FROM json_each(?))")
        .all(JSON.stringify(wanted.map((l) => l.source_key))) as { source_key: string; delivery_id: string }[];
      for (const r of rows) add(existing, r.source_key, r.delivery_id);
    }
    const links: DeliveryLink[] = [];
    let present = 0, conflicting = 0;
    for (const l of wanted) {
      const prior = existing.get(l.source_key);
      if (prior?.has(l.delivery_id)) present += 1;
      else if (prior && prior.size > 0) conflicting += 1;
      else links.push(l);
    }

    return {
      links,
      summary: {
        runs: runs.length,
        runs_with_pr: withPr,
        runs_with_synced_pr: runDelivery.size,
        sessions_matched: wanted.length,
        sessions_ambiguous: ambiguous,
        links_existing: present,
        links_new: links.length,
        links_conflicting: conflicting,
      },
    };
  }, opts.storePath);
}

/** Write a plan's new links through the delivery ledger (idempotent). */
export function applyWorkflowSessionLinks(plan: WorkflowLinkPlan, storePath?: string): number {
  if (plan.links.length > 0) addLinks(plan.links, storePath);
  return plan.links.length;
}
