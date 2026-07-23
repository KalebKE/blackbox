import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import yaml from "js-yaml";

/**
 * Canonical repo tags — ONE lowercase vocabulary shared by usage events and
 * work units, so every tag is a two-sided bucket (tokens/cost AND SP).
 *
 * A repo's canonical tag = its repos.yaml `names:` entry (basename
 * otherwise), lowercased. `tag_aliases:` in repos.yaml maps crew repo_ids to
 * canonical tags where they drift (shipped default: billfold →
 * billfold-backend; the rest agree after lowercasing).
 */

const SHIPPED_ALIASES: Record<string, string> = {
  billfold: "billfold-backend",
  // Worktree-dir last resort only — OBD2/ worktrees interleave android + ios
  // WIs; events.db resolution (crewWiRepoId) handles those exactly.
  obd2: "obd2-android",
};

interface RepoTagConfig {
  names: Map<string, string>; // realpath -> display name
  aliases: Record<string, string>;
}

let configCache: RepoTagConfig | null = null;
const cwdCache = new Map<string, string | null>();

function reposConfigPath(): string {
  return process.env.BLACKBOX_REPOS ?? path.join(os.homedir(), ".blackbox", "repos.yaml");
}

/** Tests only. */
export function clearRepoTagCache(): void {
  configCache = null;
  cwdCache.clear();
  rootCache.clear();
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

function config(): RepoTagConfig {
  if (configCache) return configCache;
  const names = new Map<string, string>();
  const aliases: Record<string, string> = { ...SHIPPED_ALIASES };
  try {
    const doc = yaml.load(fs.readFileSync(reposConfigPath(), "utf8")) as Record<
      string,
      unknown
    > | null;
    if (doc && typeof doc.names === "object" && doc.names !== null) {
      for (const [k, v] of Object.entries(doc.names as Record<string, unknown>)) {
        names.set(realOrSelf(expandHome(k)), String(v));
      }
    }
    if (doc && typeof doc.tag_aliases === "object" && doc.tag_aliases !== null) {
      for (const [k, v] of Object.entries(doc.tag_aliases as Record<string, unknown>)) {
        aliases[k.toLowerCase()] = String(v).toLowerCase();
      }
    }
  } catch {
    // no repos.yaml — basenames + shipped aliases
  }
  configCache = { names, aliases };
  return configCache;
}

/** Canonical (lowercase) tag for a repo display name. */
export function canonicalRepoTag(name: string): string {
  return name.toLowerCase();
}

/** Display name for a repo root (repos.yaml names entry or dir basename). */
export function repoNameForRoot(root: string): string {
  return config().names.get(realOrSelf(root)) ?? path.basename(root);
}

/** Canonical tag for a crew repo_id (lowercase + alias map). */
export function aliasRepoId(repoId: string): string {
  const lower = repoId.toLowerCase();
  return config().aliases[lower] ?? lower;
}

function gitOut(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}

const rootCache = new Map<string, string | null>();

/**
 * PRIMARY repo root for a directory. A linked worktree's toplevel is itself,
 * but its identity is the parent repo's — resolve through git-common-dir
 * (the primary's .git) so worktrees (crew workspaces, ~/.worktrees/*, /tmp
 * scratch worktrees) inherit the root repo, never mint their own.
 */
export function primaryRepoRoot(dir: string | null | undefined): string | null {
  if (typeof dir !== "string" || dir === "") return null;
  if (rootCache.has(dir)) return rootCache.get(dir)!;

  let root: string | null = null;
  try {
    const top = gitOut(dir, ["rev-parse", "--show-toplevel"]);
    if (top !== "") {
      root = top;
      // Relative --git-common-dir output is relative to the INVOCATION cwd —
      // ask for absolute to sidestep the ambiguity entirely.
      const common = gitOut(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
      if (path.basename(common) === ".git") {
        root = path.dirname(realOrSelf(common));
      }
    }
    if (root === os.homedir()) root = null;
  } catch {
    root = null; // not a repo / dir gone
  }
  rootCache.set(dir, root);
  return root;
}

/**
 * Canonical repo tag for a session cwd: primary repo root → names-mapped
 * display name (basename otherwise), lowercased. null when the cwd isn't
 * inside a git repo (or resolves to $HOME). Cached per cwd.
 */
export function repoTagForCwd(cwd: string | null | undefined): string | null {
  if (typeof cwd !== "string" || cwd === "") return null;
  if (cwdCache.has(cwd)) return cwdCache.get(cwd)!;

  const root = primaryRepoRoot(cwd);
  const tag =
    root === null
      ? null
      : canonicalRepoTag(config().names.get(realOrSelf(root)) ?? path.basename(root));
  cwdCache.set(cwd, tag);
  return tag;
}
