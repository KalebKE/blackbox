import path from "node:path";
import { crew, realOrSelf } from "../config";
import { desktopPlacement } from "../crew-workflows";

/** Resolve the configured root itself: historical child directories may be gone. */
export function crewPathSuffix(cwd: string, root = crew().root): string | null {
  for (const prefix of new Set([root, realOrSelf(root)])) {
    if (cwd.startsWith(prefix + "/")) return cwd.slice(prefix.length + 1);
  }
  return null;
}

/**
 * Classify a transcript cwd into a fleet lane + source + work reference.
 *
 *  - desktop Skeleton Crew paths (<profile>/worktrees/{dir}/{workspace},
 *    <profile>/agents/…) are placed from the desktop store's terminal
 *    records (crew-workflows.ts): workflow agents → lane "pipeline", source
 *    "skeleton-crew", work_ref = workflow run id, project = repo_id; a
 *    task's Captain → "oversight"; operator ad-hoc agents → "interactive".
 *  - legacy crew worktree paths (~/.skeleton-crew/worktrees/{repo}/{wi}-{node}) →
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

export function classify(
  cwd: string | null | undefined,
  defaultSource: string,
  sessionId?: string | null,
): AttributionResult {
  if (typeof cwd !== "string") {
    return { lane: "interactive", source: defaultSource, work_ref: null, project: null };
  }

  const placed = desktopPlacement(cwd, sessionId);
  if (placed !== null) {
    const project = placed.repo_id ?? placed.dir;
    if (placed.lane === "pipeline") {
      return { lane: "pipeline", source: "skeleton-crew", work_ref: placed.run_id, project };
    }
    return { lane: placed.lane, source: defaultSource, work_ref: null, project };
  }

  const worktreeFragment = crew().worktreeFragment;
  const suffix = crewPathSuffix(cwd);
  if (cwd.includes(worktreeFragment) || suffix?.startsWith("worktrees/")) {
    const rest = suffix?.startsWith("worktrees/") ? suffix.slice(10) : cwd.split(worktreeFragment).pop() ?? "";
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
  return crew().oversightFragments.some((f) => cwd.includes(f)) || /^(agents|admiral|monitor)(\/|$)/.test(crewPathSuffix(cwd) ?? "");
}

// Worktree dir is `{work_item_id}-{node_id}`; WI ids end in `-auto`, so the
// first `-auto-` boundary splits WI from a node that may contain dashes.
function splitWiNode(seg: string): { wi: string; node: string | null } {
  const idx = seg.indexOf("-auto-");
  if (idx >= 0) return { wi: seg.slice(0, idx) + "-auto", node: seg.slice(idx + 6) };
  return { wi: seg, node: null };
}
