import { creditWeights, crew } from "./config";

export { creditWeights } from "./config";

/**
 * Delivery credit follows the WORK, not the tokens.
 *
 * Credit for a delivery used to be split across models by raw token share of
 * the segment, which rewards volume: a model that planned expensively out-
 * credited one that implemented cheaply. Measured live before this existed —
 * gpt-5.6-luna ran `implementing` 45 times in 30 days (more than sol's 22)
 * and earned ~5 credited deliveries to sol's 84, purely because its tokens
 * were thin. The operator's rule: implementations are what we primarily care
 * about; planning and review earn a lesser, configurable stake.
 *
 * The role comes from the cwd the usage was recorded under. Crew worktrees
 * encode the pipeline node in the leaf directory (`<wi>-auto-<node>`) — the
 * same convention attribution.ts parses for work_ref and then discards.
 * Everything else — interactive sessions in a repo, roleless sources with no
 * cwd at all — is treated as implementing: a human driving an agent in a
 * checkout IS implementation, and an unknown signal must not shrink credit.
 */

const NODE_MARKER = "-auto-";

/** Planning-shaped nodes: deciding what to build. */
const PLANNING_NODES = new Set([
  "planning",
  "grooming",
  "triage",
  "needs_decomposition",
  "decomposed",
]);

/** Review-shaped nodes: judging what was built. */
const REVIEW_NODES = new Set([
  "local_review",
  "pr_guardian",
  "technical_sanity",
  "merge_conflicts",
  "merged",
]);

/**
 * The pipeline node a cwd was working under, or "interactive" when it
 * carries none. Subdirectories are expected — agents run builds from deep
 * inside the worktree — so the node is cut at the first path separator.
 */
export function roleOf(cwd: string | null | undefined): string {
  if (typeof cwd !== "string" || cwd === "") return "interactive";
  if (!cwd.includes(crew().worktreeFragment)) return "interactive";
  const idx = cwd.indexOf(NODE_MARKER);
  if (idx === -1) return "interactive";
  const node = cwd.slice(idx + NODE_MARKER.length);
  const slash = node.indexOf("/");
  return slash === -1 ? node : node.slice(0, slash);
}

/**
 * The credit weight for usage recorded under this cwd. Implementing — and
 * any role this module does not recognise — is 1.0: a NEW pipeline stage
 * must show up at full weight and be classified deliberately, not vanish
 * from the credit ledger because nobody updated a Set.
 */
export function creditWeight(cwd: string | null | undefined): number {
  const role = roleOf(cwd);
  if (PLANNING_NODES.has(role)) return creditWeights().planning;
  if (REVIEW_NODES.has(role)) return creditWeights().review;
  return 1;
}
