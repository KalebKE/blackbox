import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { deliveryConfig, type DeliveryConfig } from "./config";
import { GitHubClient } from "./github";
import { saveSnapshot, snapshots } from "./ledger";
import { withStore } from "../store";
import type { PullRequestSnapshot } from "./types";

/**
 * Survival: did a merged PR stay on its delivery branch for `survival_days`, or was it
 * reverted, or linked from a regression issue, inside that window?
 *
 * Read once per PR, after the window has closed, never while it is open: the outcome only
 * counts once the window is over (`verifyDelivery` holds the PR at "pending" until then),
 * so earlier reads only spend quota. A revert on the branch is a commit, so it comes from a
 * local commits-only git mirror of the branch (`git fetch` is not REST API traffic). Only the
 * regression-labelled issue timeline needs the API: one call per PR, once.
 */

const DAY_MS = 86_400_000;

/** When a snapshot's survival was observed through, in ms since the epoch; 0 if never. */
export function survivalObservedThrough(pr: PullRequestSnapshot): number {
  const explicit = Date.parse(pr.survival_observed_through ?? "");
  if (Number.isFinite(explicit)) return explicit;
  // Snapshots audited by the old per-poll API read: observed through their sync.
  return pr.audit_complete ? Date.parse(pr.synced_at) || 0 : 0;
}

export function survivalWindowEnd(pr: PullRequestSnapshot, cfg: DeliveryConfig): number | null {
  return pr.merged_at ? Date.parse(pr.merged_at) + cfg.survival_days * DAY_MS : null;
}

export interface SurvivalOptions {
  cfg?: DeliveryConfig;
  client?: GitHubClient;
  storePath?: string;
  /** Where the bare mirrors live; default `~/.blackbox/git`. */
  gitDir?: string;
  /** The clone URL for a repository; default `https://github.com/<repo>.git`. */
  remote?: (repo: string) => string;
}

export async function checkSurvival(repo: string, opts: SurvivalOptions = {}): Promise<{ checked: number }> {
  const cfg = opts.cfg ?? deliveryConfig();
  const client = opts.client ?? new GitHubClient(cfg.github_token, fetch, cfg.github_accounts);
  const now = Date.now();
  // History imported from before sync_since is not re-audited, exactly as collection skips it.
  const floor = cfg.sync_since ? Date.parse(cfg.sync_since) : 0;
  const due = withStore(snapshots, opts.storePath).filter(pr => {
    const end = survivalWindowEnd(pr, cfg);
    return pr.repo.toLowerCase() === repo.toLowerCase() && pr.merge_sha && end !== null &&
      Date.parse(pr.merged_at!) >= floor && pr.base_branch === pr.delivery_branch &&
      now >= end && survivalObservedThrough(pr) < end;
  });
  if (!due.length) return { checked: 0 };

  const mirror = path.join(opts.gitDir ?? path.join(os.homedir(), ".blackbox", "git"), `${repo}.git`);
  const env = await gitAuth(client, repo);
  const remote = (opts.remote ?? (r => `https://github.com/${r}.git`))(repo);
  for (const branch of new Set(due.map(pr => pr.delivery_branch))) syncMirror(mirror, remote, branch, env);

  const errors: string[] = [];
  let checked = 0;
  for (const pr of due) {
    const end = new Date(survivalWindowEnd(pr, cfg)!).toISOString();
    try {
      const refs = reverts(mirror, pr, end, env).map(sha => `https://github.com/${pr.repo}/commit/${sha}`);
      refs.push(...await regressionIssues(client, pr, end));
      saveSnapshot({
        ...pr, regression_refs: [...new Set([...pr.regression_refs, ...refs])], audit_complete: true,
        survival_observed_through: end, synced_at: new Date().toISOString(),
      }, opts.storePath);
      checked++;
    } catch (e) {
      errors.push(`#${pr.number} ${e instanceof Error ? e.message : "survival check failed"}`);
    }
  }
  if (errors.length) throw new Error(`survival check incomplete: ${errors.join("; ")}`);
  return { checked };
}

/** A commits-only bare mirror of one branch, fetched fresh. */
function syncMirror(mirror: string, remote: string, branch: string, env: NodeJS.ProcessEnv): void {
  if (!fs.existsSync(mirror)) {
    fs.mkdirSync(path.dirname(mirror), { recursive: true });
    git(["clone", "--bare", "--quiet", "--filter=tree:0", "--no-tags", "--single-branch", "--branch", branch, remote, mirror], env);
    return;
  }
  git(["-C", mirror, "fetch", "--quiet", "--no-tags", "--filter=tree:0", remote, `+refs/heads/${branch}:refs/heads/${branch}`], env);
}

/** Commits on the delivery branch inside the window that say they revert the merge. */
function reverts(mirror: string, pr: PullRequestSnapshot, end: string, env: NodeJS.ProcessEnv): string[] {
  // Commit messages are all it needs; a missing object is an error, never a lazy fetch.
  const out = git(["-C", mirror, "log", `refs/heads/${pr.delivery_branch}`, `--since=${pr.merged_at}`, `--until=${end}`,
    "--regexp-ignore-case", "--fixed-strings", `--grep=this reverts commit ${pr.merge_sha}`, "--format=%H"],
    { ...env, GIT_NO_LAZY_FETCH: "1" });
  return out.split("\n").map(l => l.trim()).filter(Boolean);
}

type TimelineEvent = { event: string; created_at?: string; source?: { issue?: { html_url: string; state: string; labels?: { name: string }[] } } };

/** Issues labelled regression, hotfix or revert that referenced the PR inside the window. */
async function regressionIssues(client: GitHubClient, pr: PullRequestSnapshot, end: string): Promise<string[]> {
  const events = await client.pages<TimelineEvent>(`/repos/${pr.repo}/issues/${pr.number}/timeline`);
  return events.flatMap(event => {
    const issue = event.source?.issue;
    return event.created_at && pr.merged_at && event.created_at >= pr.merged_at && event.created_at <= end &&
      issue?.labels?.some(l => /^(regression|hotfix|revert)$/i.test(l.name)) ? [issue.html_url] : [];
  });
}

/**
 * The environment every mirror command runs in: no global or system git config, so the
 * user's URL rewrites, credential helpers and log settings never reach the mirror (a global
 * per-owner `insteadOf` sent the KalebKE mirrors to a credential-less username, and made
 * `git log` lazily fetch trees). The account's token goes in an HTTP header, in the
 * environment rather than argv.
 */
async function gitAuth(client: GitHubClient, repo: string): Promise<NodeJS.ProcessEnv> {
  const token = await client.credentialFor(repo);
  const env: NodeJS.ProcessEnv = isolated();
  if (!token) return env;
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return { ...env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}` };
}

function isolated(): NodeJS.ProcessEnv {
  return { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
}

function git(args: string[], env: NodeJS.ProcessEnv = isolated()): string {
  try {
    return execFileSync("git", args, { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 });
  } catch (e) {
    const stderr = (e as { stderr?: string }).stderr?.toString().trim().split("\n").slice(-2).join(" ") ?? "";
    throw new Error(`git ${args[0] === "-C" ? args[2] : args[0]} failed${stderr ? `: ${stderr}` : ""}`);
  }
}
