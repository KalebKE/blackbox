import { withLegacyEventsDb } from "./db";
import { workflowRuns } from "./crew-workflows";

/**
 * The slice of skeleton-crew's outcome data the dashboard needs —
 * quality_by_model (outcome anchors). Primary source: the desktop server's
 * workflow runs (crew-workflows.ts). The retired legacy pipeline's
 * node_executions / CI events are added only when a legacy store is
 * configured (history). Every function degrades to empty results when its
 * store is absent.
 */

function windowCutoff(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString();
}

function rate(num: number, total: number): number | null {
  if (total === 0) return null;
  return Math.round((num / total) * 1e4) / 1e4;
}

export interface QualityRow {
  model: string;
  review_pass: number;
  review_fail: number;
  review_pass_rate: number | null;
  ci_pass: number;
  ci_fail: number;
  ci_pass_rate: number | null;
}

interface QualityCounts {
  model: string;
  rpass: number;
  rfail: number;
  cpass: number;
  cfail: number;
}

function toRows(counts: QualityCounts[]): QualityRow[] {
  return counts
    .filter(
      (r) =>
        // `<synthetic>` is the harness's placeholder for an interrupt or
        // error message, not a model that did work (the usage ingest
        // refuses it too).
        r.model !== "<synthetic>" &&
        // A work item whose gates never ran has no outcome to report;
        // listing it as a row of dashes is noise, not coverage.
        r.rpass + r.rfail + r.cpass + r.cfail > 0,
    )
    .map((r) => ({
      model: r.model,
      review_pass: r.rpass,
      review_fail: r.rfail,
      review_pass_rate: rate(r.rpass, r.rpass + r.rfail),
      ci_pass: r.cpass,
      ci_fail: r.cfail,
      ci_pass_rate: rate(r.cpass, r.cpass + r.cfail),
    }));
}

const IMPLEMENTATION_NODE = /^implement(ation|ing)\b/;
const REVIEW_PASS = new Set(["passed", "accepted"]);
const REVIEW_FAIL = new Set(["failed", "rejected"]);

/**
 * Review/CI counters per implementing model over desktop workflow runs.
 *
 * Same contract as the legacy query below, on workflow facts:
 *  - model: STRICT LAST-ACTION — the last implementation execution of the
 *    run (node `implementation`, `implementation-<task>…`, `implementing`)
 *    that recorded a model, preferring the provider-reported model over the
 *    selected route. Runs with none are dropped, not guessed at.
 *  - review: every review-gate verdict in the run's `review_history`
 *    (`passed`/`accepted` vs `failed`/`rejected`); other decisions (a
 *    replan) are neither.
 *  - CI: the run's `pr_repair` node, once settled — passed or failed. One
 *    outcome per run: the node absorbs its own repair loop.
 * A run counts when its last implementation execution started in the window.
 */
export function workflowQualityByModel(windowDays = 14, dbPath?: string): QualityRow[] {
  const since = windowCutoff(windowDays);
  const byModel = new Map<string, QualityCounts>();
  for (const run of workflowRuns(dbPath)) {
    const impl = run.executions
      .filter((x) => x.node_id !== null && IMPLEMENTATION_NODE.test(x.node_id) && x.model !== null)
      .at(-1);
    if (!impl || impl.model === null || (impl.created_at ?? "") < since) continue;
    const row = byModel.get(impl.model) ?? { model: impl.model, rpass: 0, rfail: 0, cpass: 0, cfail: 0 };
    for (const r of run.reviews) {
      if (r.decision !== null && REVIEW_PASS.has(r.decision)) row.rpass += 1;
      else if (r.decision !== null && REVIEW_FAIL.has(r.decision)) row.rfail += 1;
    }
    if (run.ci === "passed") row.cpass += 1;
    if (run.ci === "failed") row.cfail += 1;
    byModel.set(impl.model, row);
  }
  return toRows([...byModel.values()]);
}

export interface QualitySources {
  /** Desktop events.db (default: paths.eventsDb()). */
  eventsDbPath?: string;
  /** Legacy events.db (default: configured legacy store, else none). */
  legacyEventsDbPath?: string;
}

/**
 * Review/CI pass counters per implementing model: desktop workflow runs plus,
 * when configured, the legacy pipeline's history — summed per model.
 */
export function qualityByModel(windowDays = 14, sources: QualitySources = {}): QualityRow[] {
  const sum = new Map<string, QualityCounts>();
  for (const q of [
    ...workflowQualityByModel(windowDays, sources.eventsDbPath),
    ...legacyQualityByModel(windowDays, sources.legacyEventsDbPath),
  ]) {
    const row = sum.get(q.model) ?? { model: q.model, rpass: 0, rfail: 0, cpass: 0, cfail: 0 };
    row.rpass += q.review_pass;
    row.rfail += q.review_fail;
    row.cpass += q.ci_pass;
    row.cfail += q.ci_fail;
    sum.set(q.model, row);
  }
  return toRows([...sum.values()]);
}

/**
 * LEGACY pipeline: review/CI pass counters per implementing model (crew
 * Station runs, retired 2026-11-28). Reads the legacy store only.
 *
 * Model attribution is STRICT LAST-ACTION: the last `implementing` execution
 * for a work item, because crew escalates — a weak arm can start a task a
 * stronger one finishes, and crediting the first blames a model that did not
 * ship the code. This mirrors crew's own corpus, which is the point: the two
 * systems should be comparable without either depending on the other.
 *
 * Sources deliberately chosen for COVERAGE:
 *  - model + review from `node_executions`, crew's durable per-node
 *    projection (28k rows spanning the whole history). The previous version
 *    keyed on `cost_synced` EVENTS, which crew superseded with its usage
 *    meter — 79 rows survive in the live table, so the panel was reporting
 *    on a few percent of the fleet and calling it the fleet.
 *  - review outcome from `exit_status` ('pass'/'hold', projected from the
 *    exit_contract events). `force_approved` and `session_exited` are
 *    excluded: a human waving a change through, or a session dying, is not
 *    the model passing or failing review.
 *  - CI from the events, UNIONed across the live and ARCHIVED tables — crew
 *    rotates old events out, and on the real store the archive holds 395k
 *    rows against 67k live.
 *
 * `node_executions.model` is NULL for a large minority of rows. Those work
 * items are dropped rather than guessed at (a mixed attribution rule is
 * exactly what crew's LESSONS #15 warns produces opposite conclusions).
 */
export function legacyQualityByModel(windowDays = 14, dbPath?: string): QualityRow[] {
  const since = windowCutoff(windowDays);
  try {
    return withLegacyEventsDb((db) => {
      const rows = db
        .prepare(
          `WITH last_impl AS (
             SELECT ne.work_item_id, ne.model
             FROM node_executions ne
             JOIN (
               SELECT work_item_id, MAX(id) AS max_id
               FROM node_executions
               WHERE node_id = 'implementing'
                 AND model IS NOT NULL
                 AND started_at >= ?
               GROUP BY work_item_id
             ) mx ON mx.work_item_id = ne.work_item_id AND mx.max_id = ne.id
           ),
           review AS (
             SELECT work_item_id,
                    SUM(exit_status = 'pass') AS rpass,
                    SUM(exit_status = 'hold') AS rfail
             FROM node_executions
             WHERE node_id = 'local_review'
               AND exit_status IN ('pass', 'hold')
               AND started_at >= ?
             GROUP BY work_item_id
           ),
           ci_events AS (
             SELECT work_item_id, event_type FROM work_item_events
              WHERE event_type IN ('ci_passed', 'ci_failed') AND created_at >= ?
             UNION ALL
             SELECT work_item_id, event_type FROM work_item_events_archive
              WHERE event_type IN ('ci_passed', 'ci_failed') AND created_at >= ?
           ),
           ci AS (
             SELECT work_item_id,
                    SUM(event_type = 'ci_passed') AS cpass,
                    SUM(event_type = 'ci_failed') AS cfail
             FROM ci_events GROUP BY work_item_id
           )
           SELECT li.model AS model,
                  COALESCE(SUM(r.rpass), 0) AS rpass,
                  COALESCE(SUM(r.rfail), 0) AS rfail,
                  COALESCE(SUM(c.cpass), 0) AS cpass,
                  COALESCE(SUM(c.cfail), 0) AS cfail
           FROM last_impl li
           LEFT JOIN review r ON r.work_item_id = li.work_item_id
           LEFT JOIN ci c ON c.work_item_id = li.work_item_id
           GROUP BY li.model`,
        )
        .all(since, since, since, since) as {
        model: string | null;
        rpass: number;
        rfail: number;
        cpass: number;
        cfail: number;
      }[];

      return toRows(
        rows.filter((r): r is typeof r & { model: string } => typeof r.model === "string"),
      );
    }, dbPath);
  } catch {
    return [];
  }
}
