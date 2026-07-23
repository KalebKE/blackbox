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

/** Canonical tag for a crew repo_id (lowercase + alias map). */
export function aliasRepoId(repoId: string): string {
  const lower = repoId.toLowerCase();
  return config().aliases[lower] ?? lower;
}

/**
 * Canonical repo tag for a session cwd: git toplevel → names-mapped display
 * name (basename otherwise), lowercased. null when the cwd isn't inside a
 * git repo (or is $HOME). Cached per cwd — unique cwds number in the
 * hundreds.
 */
export function repoTagForCwd(cwd: string | null | undefined): string | null {
  if (typeof cwd !== "string" || cwd === "") return null;
  if (cwdCache.has(cwd)) return cwdCache.get(cwd)!;

  let tag: string | null = null;
  try {
    const top = execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (top !== "" && top !== os.homedir()) {
      const name = config().names.get(realOrSelf(top)) ?? path.basename(top);
      tag = canonicalRepoTag(name);
    }
  } catch {
    tag = null; // not a repo / cwd gone
  }
  cwdCache.set(cwd, tag);
  return tag;
}
