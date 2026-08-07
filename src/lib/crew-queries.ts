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

// R30 PR1 merge timestamp — the moment tier-aware routing went live.
export const TIER_ROUTING_ANCHOR = "2026-05-05T22:14:49Z";

// Minimum per-cell sample size before a success rate is trustworthy.
export const MATRIX_MIN_RELIABLE_N = 5;

const MERGED_TERMINAL_PREDICATE = `
  (CASE
     WHEN json_extract(payload_json, '$.outcome') IS NOT NULL
       THEN json_extract(payload_json, '$.outcome') = 'merged'
     WHEN json_extract(payload_json, '$.kind') IS NOT NULL
       THEN json_extract(payload_json, '$.kind') = 'merged'
     ELSE json_extract(payload_json, '$.final_node') IN ('merged', 'docked')
   END)
`;

const SIZE_BUCKET_CASE = `
  CASE
    WHEN e.payload_json LIKE '%effort/xs%' OR e.payload_json LIKE '%size:XS%' OR e.payload_json LIKE '%size:xs%' THEN 'trivial'
    WHEN e.payload_json LIKE '%effort/s%'  OR e.payload_json LIKE '%size:S%'  OR e.payload_json LIKE '%size:s%'  THEN 'small'
    WHEN e.payload_json LIKE '%effort/m%'  OR e.payload_json LIKE '%size:M%'  OR e.payload_json LIKE '%size:m%'  THEN 'medium'
    WHEN e.payload_json LIKE '%effort/xl%' OR e.payload_json LIKE '%size:XL%' OR e.payload_json LIKE '%size:xl%' THEN 'large'
    WHEN e.payload_json LIKE '%effort/l%'  OR e.payload_json LIKE '%size:L%'  OR e.payload_json LIKE '%size:l%'  THEN 'large'
    ELSE 'unknown'
  END
`;

export const MATRIX_BUCKETS = ["trivial", "small", "medium", "large", "unknown"] as const;
export type MatrixBucket = (typeof MATRIX_BUCKETS)[number];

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

export interface MatrixCell {
  rate: number;
  n: number;
  reliable: boolean;
}

export interface MatrixRow {
  model: string;
  by_bucket: Record<MatrixBucket, MatrixCell>;
}

export interface ComplexityMatrix {
  rows: MatrixRow[];
  since_iso: string;
}

/**
 * Strict model × complexity success matrix: success = merged; WIs that ended
 * in operator-shaped outcomes (human_required, captain_*, watch_kill without
 * a merge, non-pipeline visibility) are excluded rather than counted as
 * failures. Rows sorted by total sample size. The since cutoff never precedes
 * TIER_ROUTING_ANCHOR (pre-anchor data is mis-routed noise).
 */
export function modelComplexityMatrix(windowDays = 14, dbPath?: string): ComplexityMatrix {
  const requested = windowCutoff(windowDays);
  const since = requested > TIER_ROUTING_ANCHOR ? requested : TIER_ROUTING_ANCHOR;
  try {
    return withEventsDb((db) => {
      const rows = db
        .prepare(
          `WITH last_impl AS (
             SELECT cs.work_item_id,
                    json_extract(cs.payload_json, '$.model') AS model
             FROM work_item_events cs
             JOIN (
               SELECT work_item_id, MAX(id) AS max_id
               FROM work_item_events
               WHERE event_type = 'cost_synced'
                 AND node_id = 'implementing'
                 AND created_at >= ?
               GROUP BY work_item_id
             ) mx ON mx.work_item_id = cs.work_item_id AND mx.max_id = cs.id
             WHERE json_extract(cs.payload_json, '$.model') IS NOT NULL
           ),
           size_bucket AS (
             SELECT DISTINCT e.work_item_id,
               ${SIZE_BUCKET_CASE} AS bucket
             FROM work_item_events e
             WHERE e.event_type = 'node_entered'
               AND e.node_id = 'intake'
               AND e.created_at >= ?
           ),
           merges AS (
             SELECT DISTINCT work_item_id
             FROM work_item_events
             WHERE event_type = 'terminal_reached'
               AND ${MERGED_TERMINAL_PREDICATE}
               AND created_at >= ?
           ),
           excluded AS (
             SELECT DISTINCT work_item_id
             FROM work_item_events
             WHERE event_type = 'terminal_reached'
               AND created_at >= ?
               AND NOT ${MERGED_TERMINAL_PREDICATE}
               AND (
                 json_extract(payload_json, '$.outcome') IN (
                   'cluster_blocked', 'issue_exhausted', 'cluster_succeeded',
                   'escalation_exhausted', 'captain_stuck', 'captain_escalated',
                   'captain_restart_clean', 'captain_mistriaged', 'api_shutdown'
                 )
                 OR json_extract(payload_json, '$.final_node') = 'human_required'
                 OR json_extract(payload_json, '$.condition') = 'human_required'
                 OR (json_extract(payload_json, '$.final_node') = 'intake'
                     AND json_extract(payload_json, '$.condition') IN ('bounced', 'intake_bounced'))
               )
             UNION
             SELECT DISTINCT k.work_item_id
             FROM work_item_events k
             WHERE k.event_type = 'watch_kill'
               AND k.created_at >= ?
               AND k.work_item_id NOT IN (SELECT work_item_id FROM merges)
             UNION
             SELECT work_item_id FROM work_item_visibility WHERE kind != 'pipeline'
           )
           SELECT li.model AS model, sb.bucket AS bucket,
                  COUNT(*) AS n,
                  SUM(CASE WHEN m.work_item_id IS NOT NULL THEN 1 ELSE 0 END) AS merges
           FROM last_impl li
           LEFT JOIN size_bucket sb USING(work_item_id)
           LEFT JOIN merges m USING(work_item_id)
           LEFT JOIN excluded x USING(work_item_id)
           WHERE x.work_item_id IS NULL
           GROUP BY li.model, sb.bucket`,
        )
        .all(since, since, since, since, since) as {
        model: string | null;
        bucket: string | null;
        n: number;
        merges: number;
      }[];

      const byModel = new Map<string, { bucket: string; n: number; merges: number }[]>();
      for (const r of rows) {
        if (typeof r.model !== "string") continue;
        const list = byModel.get(r.model) ?? [];
        if (r.bucket != null) list.push({ bucket: r.bucket, n: r.n, merges: r.merges });
        byModel.set(r.model, list);
      }

      const result: MatrixRow[] = [...byModel.entries()].map(([model, cells]) => {
        const by_bucket = {} as Record<MatrixBucket, MatrixCell>;
        for (const b of MATRIX_BUCKETS) {
          const cell = cells.find((c) => c.bucket === b);
          by_bucket[b] = cell
            ? {
                rate: cell.n > 0 ? Math.round((cell.merges / cell.n) * 1e4) / 1e4 : 0,
                n: cell.n,
                reliable: cell.n >= MATRIX_MIN_RELIABLE_N,
              }
            : { rate: 0, n: 0, reliable: false };
        }
        return { model, by_bucket };
      });

      result.sort((a, b) => total(b) - total(a));
      return { rows: result, since_iso: since };
    }, dbPath);
  } catch {
    return { rows: [], since_iso: since };
  }
}

function total(row: MatrixRow): number {
  return Object.values(row.by_bucket).reduce((s, c) => s + c.n, 0);
}
