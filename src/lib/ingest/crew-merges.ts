import { withEventsDb } from "../db";
import { aliasRepoId } from "../repo-tags";

/**
 * Best-effort mode annotation for git work units: a commit that lands within
 * ±30 min of a crew `terminal_reached(merged)` event for the same repo was a
 * crew delivery (`skeleton-crew`); everything else is `interactive`.
 *
 * Reads events.db read-only, once per pass (few hundred rows); absent
 * events.db ⇒ everything is interactive. Exact merge-SHA claims can replace
 * this when the crew starts reporting them.
 */

export const CREW_MERGE_WINDOW_MS = 30 * 60 * 1000;

export interface CrewMerge {
  repoTag: string;
  t: number; // epoch ms
}

export function loadCrewMerges(eventsDbPath?: string): CrewMerge[] {
  try {
    return withEventsDb((db) => {
      const rows = db
        .prepare(
          `SELECT repo_id AS repo, created_at AS at FROM work_item_events
           WHERE event_type = 'terminal_reached' AND node_id = 'merged'`,
        )
        .all() as { repo: string; at: string }[];
      return rows
        .map((r) => ({ repoTag: aliasRepoId(r.repo), t: Date.parse(r.at) }))
        .filter((m) => !Number.isNaN(m.t));
    }, eventsDbPath);
  } catch {
    return [];
  }
}

/** "skeleton-crew" | "interactive" for a commit in `repoTag` at `dateIso`. */
export function modeTagFor(merges: CrewMerge[], repoTag: string, dateIso: string): string {
  const t = Date.parse(dateIso);
  if (!Number.isNaN(t)) {
    for (const m of merges) {
      if (m.repoTag === repoTag && Math.abs(m.t - t) <= CREW_MERGE_WINDOW_MS) {
        return "skeleton-crew";
      }
    }
  }
  return "interactive";
}
