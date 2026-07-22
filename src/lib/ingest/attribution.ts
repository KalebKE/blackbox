import path from "node:path";

/**
 * Classify a transcript cwd into a fleet lane + source + work reference.
 *
 *  - crew worktree paths (~/.skeleton-crew/worktrees/{repo}/{wi}-{node}) →
 *    lane "pipeline", source "skeleton-crew", work_ref = wi, project = repo —
 *    attributable to the pipeline regardless of transcript origin.
 *  - oversight session dirs → lane "oversight", adapter's native source.
 *  - everything else → lane "interactive", adapter source, project = basename.
 */

export interface AttributionResult {
  lane: string;
  source: string;
  work_ref: string | null;
  project: string | null;
}

export function classify(cwd: string | null | undefined, defaultSource: string): AttributionResult {
  if (typeof cwd !== "string") {
    return { lane: "interactive", source: defaultSource, work_ref: null, project: null };
  }

  if (cwd.includes("/.skeleton-crew/worktrees/")) {
    const rest = cwd.split("/.skeleton-crew/worktrees/").pop() ?? "";
    const slash = rest.indexOf("/");
    if (slash > 0) {
      const repo = rest.slice(0, slash);
      const seg = rest.slice(slash + 1);
      const { wi } = splitWiNode(seg);
      return { lane: "pipeline", source: "skeleton-crew", work_ref: wi, project: repo };
    }
    return { lane: "pipeline", source: "skeleton-crew", work_ref: null, project: null };
  }

  if (isOversight(cwd)) {
    return { lane: "oversight", source: defaultSource, work_ref: null, project: null };
  }

  const base = path.basename(cwd);
  return {
    lane: "interactive",
    source: defaultSource,
    work_ref: null,
    project: base === "" ? null : base,
  };
}

function isOversight(cwd: string): boolean {
  return (
    cwd.includes("/.skeleton-crew/agents") ||
    cwd.includes("/.skeleton-crew/admiral") ||
    cwd.includes("/.skeleton-crew/monitor")
  );
}

// Worktree dir is `{work_item_id}-{node_id}`; WI ids end in `-auto`, so the
// first `-auto-` boundary splits WI from a node that may contain dashes.
function splitWiNode(seg: string): { wi: string; node: string | null } {
  const idx = seg.indexOf("-auto-");
  if (idx >= 0) return { wi: seg.slice(0, idx) + "-auto", node: seg.slice(idx + 6) };
  return { wi: seg, node: null };
}
