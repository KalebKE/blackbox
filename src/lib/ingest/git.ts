import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import yaml from "js-yaml";
import type Database from "better-sqlite3";
import { getOffset, putOffset, setWorkUnitRework, upsertWorkUnit, withStore } from "../store";
import { estimated, explicit, type DiffStats } from "../points";
import { canonicalRepoTag, primaryRepoRoot } from "../repo-tags";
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
    // Worktree-aware: a cwd inside a linked worktree resolves to the PRIMARY
    // repo root, so worktrees never mint their own repo identity.
    const root = primaryRepoRoot(cwd);
    if (root && root !== home) roots.add(realOrSelf(root));
  }

  const exclude = new Set(config.exclude.map(realOrSelf));
  const include = config.include.map(realOrSelf).filter((p) => gitToplevel(p) !== null);

  const out = [...roots].filter((r) => !exclude.has(r));
  for (const inc of include) if (!out.includes(inc)) out.push(inc);
  return out.sort();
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
  files: string[];
  taskType: string;
}

// --numstat lines: "<insertions>\t<deletions>\t<path>" ("-" for binary).
const NUMSTAT = /^(\d+|-)\t(\d+|-)\t(.+)$/;

const MAX_FILES = 100;

// Conventional-commit task-type buckets (the complexity TYPE axis).
export function taskTypeOf(subject: string): string {
  if (/^revert\b/i.test(subject)) return "revert";
  const m = subject.match(/^(feat|fix|refactor|perf|test|docs|chore|style|build|ci)[(:!]/i);
  if (!m) return "other";
  const t = m[1].toLowerCase();
  if (t === "style" || t === "build" || t === "ci") return "chore";
  return t;
}

export function parseLog(raw: string): Commit[] {
  const out: Commit[] = [];
  for (const record of raw.split(RS)) {
    if (record.trim() === "") continue;
    // Format ends %B with a trailing FS, so the numstat tail is unambiguously
    // separated from the message.
    const parts = record.split(FS);
    if (parts.length < 5) continue;
    const [sha, date, authorEmail, message] = parts;
    const tail = parts.slice(4).join(FS);
    if (!sha.trim() || !date) continue;

    const files: string[] = [];
    let insertions = 0;
    let deletions = 0;
    for (const line of tail.split("\n")) {
      const m = line.trim().match(NUMSTAT);
      if (!m) continue;
      if (files.length < MAX_FILES) files.push(m[3]);
      if (m[1] !== "-") insertions += parseInt(m[1], 10);
      if (m[2] !== "-") deletions += parseInt(m[2], 10);
    }
    const filesChanged = tail.split("\n").filter((l) => NUMSTAT.test(l.trim())).length;
    const diff: DiffStats | null =
      filesChanged > 0 ? { files_changed: filesChanged, insertions, deletions } : null;

    const msg = message.trim();
    out.push({
      sha: sha.trim(),
      date,
      authorEmail,
      message: msg,
      diff,
      files,
      taskType: taskTypeOf(msg.split("\n")[0] ?? ""),
    });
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
        `--format=${RS}%H${FS}%cI${FS}%aE${FS}%B${FS}`,
        "--numstat",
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
      diff_stats_json: JSON.stringify({ ...(c.diff ?? {}), files: c.files }),
      task_type: c.taskType,
      // Two-sided buckets: the repo's canonical tag + the mode that
      // delivered it (crew merge within ±30 min of a crew merged event).
      tags: [repoTag, modeTagFor(crewMerges, repoTag, deliveredAt)],
    });
    if (isNew) count += 1;
  }

  stampRework(db, repoName, commits);

  putOffset(db, SOURCE, cursorKey, newestDate);
  return count;
}

const REWORK_WINDOW_MS = 7 * 24 * 3600 * 1000;

// The verifier signal: a fix/revert commit F reworks earlier deliveries in
// the same repo that share ≥1 file, within 7 days. Implicit operator
// feedback — "the rate at which users edit the generated text", recorded by
// git itself. First stamp wins; accumulates as history arrives.
function stampRework(db: Database.Database, repoName: string, commits: Commit[]): void {
  const fixes = commits.filter(
    (c) => (c.taskType === "fix" || c.taskType === "revert") && c.files.length > 0,
  );
  if (fixes.length === 0) return;

  const candidates = db
    .prepare(
      `SELECT ref, delivered_at AS at, diff_stats_json AS diff FROM work_units
       WHERE source = ? AND project = ? AND rework_ref IS NULL AND delivered_at >= ?`,
    )
    .all(
      SOURCE,
      repoName,
      new Date(
        Math.min(...fixes.map((f) => Date.parse(f.date))) - REWORK_WINDOW_MS,
      ).toISOString(),
    ) as { ref: string; at: string; diff: string | null }[];

  for (const fix of fixes) {
    const fixRef = `${repoName}@${fix.sha.slice(0, 12)}`;
    const fixT = Date.parse(fix.date);
    const fixFiles = new Set(fix.files);
    for (const cand of candidates) {
      if (cand.ref === fixRef) continue;
      const t = Date.parse(cand.at);
      if (Number.isNaN(t) || t >= fixT || fixT - t > REWORK_WINDOW_MS) continue;
      let files: string[] = [];
      try {
        files = (JSON.parse(cand.diff ?? "{}") as { files?: string[] }).files ?? [];
      } catch {
        continue;
      }
      if (files.some((f) => fixFiles.has(f))) {
        setWorkUnitRework(db, SOURCE, cand.ref, fixRef);
      }
    }
  }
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
