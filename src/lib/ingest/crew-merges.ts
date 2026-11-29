import { withLegacyEventsDb } from "../db";
import { workflowRuns } from "../crew-workflows";
import { aliasRepoId } from "../repo-tags";

/**
 * Mode annotation for git work units: a commit Skeleton Crew merged is a
 * crew delivery (`skeleton-crew`); everything else is `interactive`.
 *
 * Sources, both read-only and read once per pass:
 *  - the desktop store's workflow runs — a passed `enqueue_merge` receipt
 *    carries the exact merge commit, so those commits match by SHA;
 *  - the retired legacy pipeline's `terminal_reached(merged)` events, when a
 *    legacy store is configured — no SHA, so a commit landing within ±30 min
 *    in the same repo counts (the original heuristic, kept for history).
 * An absent store contributes nothing ⇒ everything is interactive.
 */

export const CREW_MERGE_WINDOW_MS = 30 * 60 * 1000;

export interface CrewMerge {
  repoTag: string;
  t: number; // epoch ms (NaN-free; 0 when only the SHA is known)
  /** Exact merge commit, when the producer recorded it. */
  sha?: string;
}

export function loadCrewMerges(eventsDbPath?: string, legacyEventsDbPath?: string): CrewMerge[] {
  const merges: CrewMerge[] = [];
  for (const run of workflowRuns(eventsDbPath)) {
    if (!run.merge) continue;
    const t = run.merge.merged_at ? Date.parse(run.merge.merged_at) : 0;
    merges.push({
      repoTag: run.repo_id ? aliasRepoId(run.repo_id) : "",
      t: Number.isNaN(t) ? 0 : t,
      sha: run.merge.commit_sha.toLowerCase(),
    });
  }
  try {
    withLegacyEventsDb((db) => {
      const rows = db
        .prepare(
          `SELECT repo_id AS repo, created_at AS at FROM work_item_events
           WHERE event_type = 'terminal_reached' AND node_id = 'merged'`,
        )
        .all() as { repo: string; at: string }[];
      for (const r of rows) {
        const t = Date.parse(r.at);
        if (!Number.isNaN(t)) merges.push({ repoTag: aliasRepoId(r.repo), t });
      }
    }, legacyEventsDbPath);
  } catch {
    // no legacy store configured (or absent): history only, so nothing lost
  }
  return merges;
}

let wiMapCache: Map<string, string> | null = null;

/** Tests only. */
export function clearCrewWiCache(): void {
  wiMapCache = null;
}

/**
 * Resolve a LEGACY crew worktree path segment (`{wi}-{node}`) to the WI's
 * repo_id — the legacy events.db is the source of truth (worktree DIRS
 * interleave repos: billFold/ holds bf* AND bfi* WIs, OBD2/ holds obd* AND
 * tqi*; `sub-*` ids are prefix-ambiguous). Longest matching WI key wins.
 * null when no legacy store is configured or the segment matches nothing.
 * Cached per process — the legacy store no longer changes.
 */
export function crewWiRepoId(segment: string, legacyEventsDbPath?: string): string | null {
  if (wiMapCache === null) {
    try {
      wiMapCache = withLegacyEventsDb((db) => {
        const rows = db
          .prepare("SELECT DISTINCT work_item_id AS wi, repo_id AS repo FROM work_item_events")
          .all() as { wi: string; repo: string }[];
        return new Map(rows.map((r) => [r.wi, r.repo]));
      }, legacyEventsDbPath);
    } catch {
      wiMapCache = new Map();
    }
  }
  let best: string | null = null;
  let bestLen = -1;
  for (const [wi, repo] of wiMapCache) {
    if ((segment === wi || segment.startsWith(wi + "-")) && wi.length > bestLen) {
      best = repo;
      bestLen = wi.length;
    }
  }
  return best;
}

/**
 * "skeleton-crew" | "interactive" for a commit in `repoTag` at `dateIso`.
 * `sha` (full or abbreviated, ≥7 chars) matches a recorded merge commit
 * exactly, in any repo; otherwise the legacy ±30 min same-repo window.
 */
export function modeTagFor(merges: CrewMerge[], repoTag: string, dateIso: string, sha?: string | null): string {
  const prefix = typeof sha === "string" && /^[0-9a-f]{7,64}$/i.test(sha) ? sha.toLowerCase() : null;
  if (prefix !== null && merges.some((m) => m.sha !== undefined && m.sha.startsWith(prefix))) {
    return "skeleton-crew";
  }
  const t = Date.parse(dateIso);
  if (!Number.isNaN(t)) {
    for (const m of merges) {
      if (m.sha === undefined && m.repoTag === repoTag && Math.abs(m.t - t) <= CREW_MERGE_WINDOW_MS) {
        return "skeleton-crew";
      }
    }
  }
  return "interactive";
}
