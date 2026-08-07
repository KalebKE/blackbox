import { withEventsDb } from "./db";

/**
 * The slice of skeleton-crew's event-store queries the dashboard needs —
 * quality_by_model (outcome anchors) and the model × complexity success
 * matrix. Read-only over `~/.skeleton-crew/events.db`; every function
 * degrades to empty results when the events store is absent.
 *
 * Ported from the reference `Blackbox.Queries` (branch elixir-reference),
 * which ported them from crew.
 */

function windowCutoff(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString();
}

function rate(num: number, total: number): number | null {
  if (total === 0) return null;
  return Math.round((num / total) * 1e4) / 1e4;
}

/**
 * The hole in crew's own event history: the archive table ends before the
 * live table begins. Work items in the hole run zero CI gates — they drop
 * out of the anchors rather than skew them, but a reader deserves to know
 * the outage exists. Detected from the data (never hardcoded) so it heals
 * itself if crew backfills.
 */
export function eventsGap(dbPath?: string): { from: string; to: string } | null {
  try {
    return withEventsDb((db) => {
      const row = db
        .prepare(
          `SELECT (SELECT MAX(created_at) FROM work_item_events_archive) AS arch_end,
                  (SELECT MIN(created_at) FROM work_item_events) AS live_start`,
        )
        .get() as { arch_end: string | null; live_start: string | null } | undefined;
      if (!row?.arch_end || !row.live_start) return null;
      const gapDays = (Date.parse(row.live_start) - Date.parse(row.arch_end)) / 86_400_000;
      if (gapDays <= 2) return null;
      return { from: row.arch_end.slice(0, 10), to: row.live_start.slice(0, 10) };
    }, dbPath);
  } catch {
    return null;
  }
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

/**
 * Review/CI pass counters per implementing model (crew runs).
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
 * exactly what crew's LESSONS #15 warns produces opposite conclusions); use
 * `implCoverage` to report how much of the window that is.
 */
export function qualityByModel(windowDays = 14, dbPath?: string): QualityRow[] {
  const since = windowCutoff(windowDays);
  try {
    return withEventsDb((db) => {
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

      return rows
        .filter(
          (r): r is typeof r & { model: string } =>
            typeof r.model === "string" &&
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
    }, dbPath);
  } catch {
    return [];
  }
}

/**
 * How many work items in the window could be attributed to a model at all.
 * `node_executions.model` is unpopulated for a large minority of rows, so the
 * panel says what it is speaking for instead of letting a shrinking
 * denominator pass as a complete picture.
 */
export function implCoverage(
  windowDays = 14,
  dbPath?: string,
): { attributed: number; total: number } {
  const since = windowCutoff(windowDays);
  try {
    return withEventsDb((db) => {
      const row = db
        .prepare(
          `SELECT COUNT(DISTINCT work_item_id) AS total,
                  COUNT(DISTINCT CASE WHEN model IS NOT NULL THEN work_item_id END) AS attributed
           FROM node_executions
           WHERE node_id = 'implementing' AND started_at >= ?`,
        )
        .get(since) as { total: number; attributed: number };
      return { attributed: row.attributed, total: row.total };
    }, dbPath);
  } catch {
    return { attributed: 0, total: 0 };
  }
}
