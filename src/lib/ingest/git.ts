import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import yaml from "js-yaml";
import type Database from "better-sqlite3";
import { getOffset, putOffset, upsertWorkUnit, withStore } from "../store";
import { estimated, explicit, type DiffStats } from "../points";
import { canonicalRepoTag } from "../repo-tags";
import { loadCrewMerges, modeTagFor, type CrewMerge } from "./crew-merges";
import { stampScan, type ScanSummary } from "./util";

/**
 * Turn git history into delivered work units: every FIRST-PARENT commit on a
 * repo's default branch is one delivery (squash-merged PRs count once, and so
 * do direct-to-main commits — most solo interactive work). This is how
 * interactive/harness work "reports effort with token usage" without any
 * agent cooperation: the deliverable IS the commit. An explicit `**N SP**`
 * marker in the commit message overrides the diff-size heuristic.
 *
 * Git history is the SOLE delivery source for every repo — crew merges and
 * interactive commits alike (operator decision 2026-07-22: no crew/non-crew
 * split; one ledger). With `fetch: true` (backfill), each repo is
 * `git fetch`ed first and BOTH the local default branch (unpushed
 * interactive commits) and `origin/<branch>` (unpulled remote merges) are
 * scanned — shared trunk commits dedup by SHA via the ref key.
 *
 * Repo discovery: distinct usage_events cwds → git toplevels, minus tmp
 * paths; `~/.blackbox/repos.yaml` pins the full estate:
 *
 *     include: [~/Projects/extra-repo]
 *     exclude: [~/Projects/noisy-repo]
 *     since: "2026-03-01"                # backfill floor
 *     authors: [kaleb]                   # author-email substring filter
 *     names:                             # display name per path (basename
 *       ~/xCodeProjects/billFold: billfold-ios   # collisions: two dirs named
 *       ~/StudioProjects/OBD2: obd2-android      # billFold/OBD2 are different
 *       ~/xCodeProjects/OBD2: tracqi-ios         # repos)
 *
 * Work unit: source "git", ref "<repoName>@<sha12>" (UNIQUE upsert ⇒
 * idempotent), project = repoName, tags [repoName]. Cursor per repo = last
 * committer date (an optimization; re-scans are harmless).
 */

export const SOURCE = "git";

const RS = "\x1e"; // record separator
const FS = "\x1f"; // field separator

export interface GitOpts {
  storePath?: string;
  /** Explicit repo roots (tests / overrides) — skips discovery. */
  repos?: string[];
  reposConfigPath?: string;
  /** Backfill floor override (ISO date). */
  sinceFloor?: string;
  /** git fetch origin before scanning (backfill only — network). */
  fetch?: boolean;
  /** events.db override for the crew-merge mode annotation (tests). */
  eventsDbPath?: string;
  full?: boolean;
}

interface ReposConfig {
  include: string[];
  exclude: string[];
  since: string | null;
  authors: string[];
  names: Map<string, string>;
}

export function scan(opts: GitOpts = {}): ScanSummary {
  const config = loadReposConfig(opts.reposConfigPath);

  return withStore((db) => {
    const repos = opts.repos ?? discoverRepos(db, config);
    const floor =
      opts.sinceFloor ?? config.since ?? minUsageTs(db) ?? isoDaysAgo(90);
    const crewMerges = loadCrewMerges(opts.eventsDbPath);

    let count = 0;
    const perRepo: Record<string, number> = {};
    for (const repo of repos) {
      if (opts.fetch) fetchOrigin(repo);
      const name = config.names.get(realOrSelf(repo)) ?? path.basename(repo);
      const n = scanRepo(db, repo, name, floor, config.authors, opts.full ?? false, crewMerges);
      perRepo[name] = n;
      count += n;
    }
    stampScan(db, SOURCE);
    return { source: SOURCE, count, repos: perRepo };
  }, opts.storePath);
}

function fetchOrigin(repo: string): void {
  try {
    execFileSync("git", ["-C", repo, "fetch", "--quiet", "origin"], {
      stdio: "ignore",
      timeout: 60_000,
    });
  } catch {
    // no remote / offline / timeout — scan what's local
  }
}

// -------------------------------------------------------------------
// Repo discovery
// -------------------------------------------------------------------

function loadReposConfig(configPath?: string): ReposConfig {
  const p =
    configPath ??
    process.env.BLACKBOX_REPOS ??
    path.join(os.homedir(), ".blackbox", "repos.yaml");
  const empty: ReposConfig = {
    include: [],
    exclude: [],
    since: null,
    authors: [],
    names: new Map(),
  };
  let doc: unknown;
  try {
    doc = yaml.load(fs.readFileSync(p, "utf8"));
  } catch {
    return empty;
  }
  if (typeof doc !== "object" || doc === null) return empty;
  const d = doc as Record<string, unknown>;
  const list = (v: unknown): string[] =>
    Array.isArray(v) ? v.map((x) => expandHome(String(x))) : [];
  const names = new Map<string, string>();
  if (typeof d.names === "object" && d.names !== null && !Array.isArray(d.names)) {
    for (const [k, v] of Object.entries(d.names as Record<string, unknown>)) {
      names.set(realOrSelf(expandHome(k)), String(v));
    }
  }
  return {
    include: list(d.include),
    exclude: list(d.exclude),
    since: typeof d.since === "string" ? d.since : null,
    authors: Array.isArray(d.authors) ? d.authors.map(String) : [],
    names,
  };
}

function expandHome(p: string): string {
  return p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p;
}

function realOrSelf(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

export function discoverRepos(db: Database.Database, config: ReposConfig): string[] {
  const home = os.homedir();
  const cwds = (
    db.prepare("SELECT DISTINCT cwd FROM usage_events WHERE cwd IS NOT NULL").all() as {
      cwd: string;
    }[]
  ).map((r) => r.cwd);

  const roots = new Set<string>();
  for (const cwd of cwds) {
    if (cwd === home) continue;
    if (cwd.startsWith("/tmp") || cwd.startsWith("/private/")) continue;
    if (cwd.includes("/.skeleton-crew/worktrees/")) continue; // crew workspaces
    if (!fs.existsSync(cwd)) continue;
    const top = gitToplevel(cwd);
    if (top && top !== home && !isLinkedWorktree(top)) roots.add(realOrSelf(top));
  }

  const exclude = new Set(config.exclude.map(realOrSelf));
  const include = config.include.map(realOrSelf).filter((p) => gitToplevel(p) !== null);

  const out = [...roots].filter((r) => !exclude.has(r));
  for (const inc of include) if (!out.includes(inc)) out.push(inc);
  return out.sort();
}

// A linked worktree's toplevel is itself, but it shares the primary repo's
// history — scanning it would duplicate every commit under a new ref
// namespace. Linked worktrees have a git-dir under the primary's
// .git/worktrees/, i.e. git-dir != git-common-dir.
function isLinkedWorktree(top: string): boolean {
  try {
    const gitDir = git(top, ["rev-parse", "--absolute-git-dir"]).trim();
    const commonDir = git(top, ["rev-parse", "--git-common-dir"]).trim();
    const absCommon = path.isAbsolute(commonDir) ? commonDir : path.join(top, commonDir);
    return realOrSelf(gitDir) !== realOrSelf(absCommon);
  } catch {
    return false;
  }
}

function gitToplevel(dir: string): string | null {
  try {
    return git(dir, ["rev-parse", "--show-toplevel"]).trim() || null;
  } catch {
    return null;
  }
}

function git(dir: string, args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    maxBuffer: 64 * 1024 * 1024,
  });
}

// -------------------------------------------------------------------
// Per-repo scan
// -------------------------------------------------------------------

function defaultBranch(repo: string): string | null {
  const candidates: string[] = [];
  try {
    const head = git(repo, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).trim();
    candidates.push(head.replace(/^origin\//, ""));
  } catch {
    // no origin/HEAD — fall through
  }
  candidates.push("main", "master");
  try {
    const cur = git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
    if (cur !== "HEAD") candidates.push(cur);
  } catch {
    // unborn HEAD
  }
  for (const c of candidates) {
    if (refExists(repo, `refs/heads/${c}`) || refExists(repo, `refs/remotes/origin/${c}`)) {
      return c;
    }
  }
  return null;
}

function refExists(repo: string, ref: string): boolean {
  try {
    git(repo, ["rev-parse", "--verify", "--quiet", ref]);
    return true;
  } catch {
    return false;
  }
}

// Local branch catches unpushed interactive commits; origin catches unpulled
// remote merges. Shared trunk commits dedup by SHA via the ref key.
function scanTargets(repo: string, branch: string): string[] {
  const targets: string[] = [];
  if (refExists(repo, `refs/heads/${branch}`)) targets.push(branch);
  if (refExists(repo, `refs/remotes/origin/${branch}`)) targets.push(`origin/${branch}`);
  return targets;
}

interface Commit {
  sha: string;
  date: string;
  authorEmail: string;
  message: string;
  diff: DiffStats | null;
}

const SHORTSTAT =
  /(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/;

export function parseLog(raw: string): Commit[] {
  const out: Commit[] = [];
  for (const record of raw.split(RS)) {
    if (record.trim() === "") continue;
    const [sha, date, authorEmail, rest] = record.split(FS, 4);
    if (!sha || !date || rest === undefined) continue;

    // rest = full message (%B) followed by the shortstat line(s).
    const stat = rest.match(SHORTSTAT);
    const message = stat ? rest.slice(0, stat.index).trim() : rest.trim();
    const diff: DiffStats | null = stat
      ? {
          files_changed: parseInt(stat[1], 10),
          insertions: stat[2] ? parseInt(stat[2], 10) : 0,
          deletions: stat[3] ? parseInt(stat[3], 10) : 0,
        }
      : null;
    out.push({ sha: sha.trim(), date, authorEmail, message, diff });
  }
  return out;
}

function scanRepo(
  db: Database.Database,
  repo: string,
  repoName: string,
  floor: string,
  authors: string[],
  full: boolean,
  crewMerges: CrewMerge[],
): number {
  const branch = defaultBranch(repo);
  if (branch === null) return 0;

  const cursorKey = repo;
  const since = full ? floor : (getOffset(db, SOURCE, cursorKey) ?? floor);

  const commits: Commit[] = [];
  const seenShas = new Set<string>();
  for (const target of scanTargets(repo, branch)) {
    let raw: string;
    try {
      raw = git(repo, [
        "log",
        "--first-parent",
        "-m",
        `--since=${since}`,
        `--format=${RS}%H${FS}%cI${FS}%aE${FS}%B`,
        "--shortstat",
        target,
      ]);
    } catch {
      continue;
    }
    for (const c of parseLog(raw)) {
      if (!seenShas.has(c.sha)) {
        seenShas.add(c.sha);
        commits.push(c);
      }
    }
  }

  const exists = db.prepare("SELECT 1 FROM work_units WHERE source = ? AND ref = ?");

  let count = 0;
  let newestDate = since;
  for (const c of commits) {
    if (c.date > newestDate) newestDate = c.date;
    if (authors.length > 0 && !authors.some((a) => c.authorEmail.includes(a))) continue;

    const resolved = explicit(c.message) ?? estimated(c.diff);
    if (resolved === null) continue; // empty diff, no marker → not a delivery

    const ref = `${repoName}@${c.sha.slice(0, 12)}`;
    const isNew = exists.get(SOURCE, ref) === undefined;
    const deliveredAt = new Date(c.date).toISOString();
    const repoTag = canonicalRepoTag(repoName);

    upsertWorkUnit(db, {
      source: SOURCE,
      project: repoName,
      ref,
      title: c.message.split("\n")[0].slice(0, 200),
      points: resolved.points,
      points_method: resolved.method,
      delivered_at: deliveredAt,
      diff_stats_json: c.diff ? JSON.stringify(c.diff) : null,
      // Two-sided buckets: the repo's canonical tag + the mode that
      // delivered it (crew merge within ±30 min of a crew merged event).
      tags: [repoTag, modeTagFor(crewMerges, repoTag, deliveredAt)],
    });
    if (isNew) count += 1;
  }

  putOffset(db, SOURCE, cursorKey, newestDate);
  return count;
}

// -------------------------------------------------------------------
// Helpers
// -------------------------------------------------------------------

function minUsageTs(db: Database.Database): string | null {
  const row = db.prepare("SELECT MIN(ts) AS t FROM usage_events").get() as {
    t: string | null;
  };
  return row.t;
}

function isoDaysAgo(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString();
}
