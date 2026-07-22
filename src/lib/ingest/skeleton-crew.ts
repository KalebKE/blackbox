import { withEventsDb } from "../db";
import { getOffset, putOffset, upsertWorkUnit, withStore } from "../store";
import { resolve as resolvePoints, type DiffStats } from "../points";
import { stampScan, type ScanSummary } from "./util";

/**
 * Ingest skeleton-crew deliverables into work_units.
 *
 * Reads events.db strictly read-only. Every WI that reached terminal_reached
 * at node_id='merged' becomes a work_unit (source='skeleton-crew',
 * ref=work_item_id, project=repo_id). Points resolve explicit
 * (ctx.issue_body markers) → label (ctx.effort) → estimated
 * (session_started workspace_provenance.diff_summary, MAX across sessions).
 * A merged WI with no resolvable points is NOT written — its tokens stay
 * fleet overhead.
 *
 * Resumable: cursor = highest terminal_reached event id processed.
 */

export const SOURCE = "skeleton-crew";

export interface SkeletonCrewOpts {
  storePath?: string;
  eventsDbPath?: string;
  full?: boolean;
}

interface MergedRow {
  ref: string;
  project: string;
  delivered_at: string;
  title: string | null;
  body: string | null;
  effort: string | null;
  diff: DiffStats | null;
}

export function scan(opts: SkeletonCrewOpts = {}): ScanSummary {
  const storePath = opts.storePath;
  const cursor = opts.full ? 0 : readCursor(storePath);

  let collected: { rows: MergedRow[]; maxId: number };
  try {
    collected = withEventsDb((db) => {
      const merged = db
        .prepare(
          `SELECT id, work_item_id AS wi, repo_id AS repo, created_at
           FROM work_item_events
           WHERE event_type='terminal_reached' AND node_id='merged' AND id > ?
           ORDER BY id`,
        )
        .all(cursor) as { id: number; wi: string; repo: string; created_at: string }[];

      const ctxStmt = db.prepare(
        `SELECT json_extract(payload_json,'$.ctx.issue_body') AS body,
                json_extract(payload_json,'$.ctx.effort') AS effort,
                json_extract(payload_json,'$.ctx.issue_title') AS title
         FROM work_item_events
         WHERE work_item_id=? AND event_type='node_entered'
           AND json_extract(payload_json,'$.ctx.issue_body') IS NOT NULL
         ORDER BY id DESC LIMIT 1`,
      );
      const diffStmt = db.prepare(
        `SELECT
           MAX(json_extract(payload_json,'$.workspace_provenance.diff_summary.files_changed')) AS f,
           MAX(json_extract(payload_json,'$.workspace_provenance.diff_summary.insertions')) AS i,
           MAX(json_extract(payload_json,'$.workspace_provenance.diff_summary.deletions')) AS d
         FROM work_item_events
         WHERE work_item_id=? AND event_type='session_started'`,
      );

      const rows: MergedRow[] = merged.map((m) => {
        const ctx = ctxStmt.get(m.wi) as
          | { body: string | null; effort: string | null; title: string | null }
          | undefined;
        const diffRow = diffStmt.get(m.wi) as
          | { f: number | null; i: number | null; d: number | null }
          | undefined;
        const diff: DiffStats | null =
          diffRow && !(diffRow.f == null && diffRow.i == null && diffRow.d == null)
            ? {
                files_changed: diffRow.f ?? 0,
                insertions: diffRow.i ?? 0,
                deletions: diffRow.d ?? 0,
              }
            : null;
        return {
          ref: m.wi,
          project: m.repo,
          delivered_at: m.created_at,
          title: ctx?.title ?? null,
          body: ctx?.body ?? null,
          effort: ctx?.effort ?? null,
          diff,
        };
      });

      const maxId = merged.length > 0 ? merged[merged.length - 1].id : cursor;
      return { rows, maxId };
    }, opts.eventsDbPath);
  } catch {
    // events.db unavailable — zero-count scan, still stamp coverage.
    return withStore((db) => {
      stampScan(db, SOURCE);
      return {
        source: SOURCE,
        count: 0,
        methods: { explicit: 0, label: 0, estimated: 0, none: 0 },
      };
    }, storePath);
  }

  return withStore((db) => {
    const methods = { explicit: 0, label: 0, estimated: 0, none: 0 };
    for (const u of collected.rows) {
      const resolved = resolvePoints({ body: u.body, label: u.effort, diff: u.diff });
      if (resolved) {
        upsertWorkUnit(db, {
          source: SOURCE,
          project: u.project,
          ref: u.ref,
          title: u.title,
          points: resolved.points,
          points_method: resolved.method,
          delivered_at: u.delivered_at,
          diff_stats_json: u.diff ? JSON.stringify(u.diff) : null,
          tags: [SOURCE],
        });
        methods[resolved.method] += 1;
      } else {
        methods.none += 1;
      }
    }
    if (collected.rows.length > 0) putOffset(db, SOURCE, "last_event_id", collected.maxId);
    stampScan(db, SOURCE);
    const written = methods.explicit + methods.label + methods.estimated;
    return { source: SOURCE, count: written, methods };
  }, storePath);
}

function readCursor(storePath?: string): number {
  return withStore((db) => {
    const v = getOffset(db, SOURCE, "last_event_id");
    const n = v == null ? 0 : parseInt(v, 10);
    return Number.isNaN(n) ? 0 : n;
  }, storePath);
}
