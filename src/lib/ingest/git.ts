import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import yaml from "js-yaml";
import type Database from "better-sqlite3";
import { getOffset, putOffset, upsertWorkUnit, withStore } from "../store";
import { estimated, explicit, type DiffStats } from "../points";
import { stampScan, type ScanSummary } from "./util";

/**
 * Turn git history into delivered work units: every FIRST-PARENT commit on a
 * repo's default branch is one delivery (squash-merged PRs count once, and so
 * do direct-to-main commits — most solo interactive work). This is how
 * interactive/harness work "reports effort with token usage" without any
 * agent cooperation: the deliverable IS the commit. An explicit `**N SP**`
 * marker in the commit message overrides the diff-size heuristic.
 *
 * Repo discovery: distinct usage_events cwds → git toplevels, minus tmp
 * paths, minus crew-managed repos (their SP comes from crew events — see the
 * recorded follow-up: skeleton-crew becomes a push-API producer, then this
 * exclusion drops in favor of merge-SHA claim dedup). Optional
 * `~/.blackbox/repos.yaml`:
 *
 *     include: [~/Projects/extra-repo]   # forced in (even a crew repo)
 *     exclude: [~/Projects/noisy-repo]
 *     since: "2026-03-01"                # backfill floor
 *     authors: [kaleb]                   # author-email substring filter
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
  crewConfigPath?: string;
  /** Backfill floor override (ISO date). */
  sinceFloor?: string;
  full?: boolean;
}

interface ReposConfig {
  include: string[];
  exclude: string[];
  since: string | null;
  authors: string[];
}

export function scan(opts: GitOpts = {}): ScanSummary {
  const config = loadReposConfig(opts.reposConfigPath);

  return withStore((db) => {
    const repos = opts.repos ?? discoverRepos(db, config, opts.crewConfigPath);
    const floor =
      opts.sinceFloor ?? config.since ?? minUsageTs(db) ?? isoDaysAgo(90);

    let count = 0;
    const perRepo: Record<string, number> = {};
    for (const repo of repos) {
      const n = scanRepo(db, repo, floor, config.authors, opts.full ?? false);
      perRepo[path.basename(repo)] = n;
      count += n;
    }
    stampScan(db, SOURCE);
    return { source: SOURCE, count, repos: perRepo };
  }, opts.storePath);
}

// -------------------------------------------------------------------
// Repo discovery
// -------------------------------------------------------------------

function loadReposConfig(configPath?: string): ReposConfig {
  const p =
    configPath ??
    process.env.BLACKBOX_REPOS ??
    path.join(os.homedir(), ".blackbox", "repos.yaml");
  const empty: ReposConfig = { include: [], exclude: [], since: null, authors: [] };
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
  return {
    include: list(d.include),
    exclude: list(d.exclude),
    since: typeof d.since === "string" ? d.since : null,
    authors: Array.isArray(d.authors) ? d.authors.map(String) : [],
  };
}

function expandHome(p: string): string {
  return p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p;
}

/** Crew-managed repo roots from ~/.skeleton-crew/config.yaml (path: entries). */
export function crewManagedRoots(configPath?: string): Set<string> {
  const p = configPath ?? path.join(os.homedir(), ".skeleton-crew", "config.yaml");
  const roots = new Set<string>();
  try {
    const doc = yaml.load(fs.readFileSync(p, "utf8")) as Record<string, unknown>;
    const repos = doc?.repos;
    if (typeof repos === "object" && repos !== null) {
      for (const entry of Object.values(repos as Record<string, unknown>)) {
        const rp = (entry as Record<string, unknown> | null)?.path;
        if (typeof rp === "string") {
          const real = realOrSelf(expandHome(rp));
          roots.add(real);
        }
      }
    }
  } catch {
    // no crew config — nothing to exclude
  }
  return roots;
}

function realOrSelf(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

export function discoverRepos(
  db: Database.Database,
  config: ReposConfig,
  crewConfigPath?: string,
): string[] {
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
    if (!fs.existsSync(cwd)) continue;
    const top = gitToplevel(cwd);
    if (top && top !== home) roots.add(realOrSelf(top));
  }

  const crew = crewManagedRoots(crewConfigPath);
  const exclude = new Set(config.exclude.map(realOrSelf));
  const include = config.include.map(realOrSelf).filter((p) => gitToplevel(p) !== null);

  const out = [...roots].filter((r) => !crew.has(r) && !exclude.has(r));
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
    try {
      git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${c}`]);
      return c;
    } catch {
      continue;
    }
  }
  return null;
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
  floor: string,
  authors: string[],
  full: boolean,
): number {
  const branch = defaultBranch(repo);
  if (branch === null) return 0;

  const cursorKey = repo;
  const since = full ? floor : (getOffset(db, SOURCE, cursorKey) ?? floor);

  let raw: string;
  try {
    raw = git(repo, [
      "log",
      "--first-parent",
      "-m",
      `--since=${since}`,
      `--format=${RS}%H${FS}%cI${FS}%aE${FS}%B`,
      "--shortstat",
      branch,
    ]);
  } catch {
    return 0;
  }

  const repoName = path.basename(repo);
  const exists = db.prepare("SELECT 1 FROM work_units WHERE source = ? AND ref = ?");

  let count = 0;
  let newestDate = since;
  for (const c of parseLog(raw)) {
    if (c.date > newestDate) newestDate = c.date;
    if (authors.length > 0 && !authors.some((a) => c.authorEmail.includes(a))) continue;

    const resolved = explicit(c.message) ?? estimated(c.diff);
    if (resolved === null) continue; // empty diff, no marker → not a delivery

    const ref = `${repoName}@${c.sha.slice(0, 12)}`;
    const isNew = exists.get(SOURCE, ref) === undefined;

    upsertWorkUnit(db, {
      source: SOURCE,
      project: repoName,
      ref,
      title: c.message.split("\n")[0].slice(0, 200),
      points: resolved.points,
      points_method: resolved.method,
      delivered_at: new Date(c.date).toISOString(),
      diff_stats_json: c.diff ? JSON.stringify(c.diff) : null,
      tags: [repoName],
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
