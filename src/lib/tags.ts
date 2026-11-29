import fs from "node:fs";
import * as yaml from "./yaml";
import { config } from "./db";
import { crew, tagRules } from "./config";
import { aliasRepoId, repoTagForCwd } from "./repo-tags";
import { crewWiRepoId } from "./ingest/crew-merges";
import { desktopPlacement } from "./crew-workflows";

/**
 * Resolve the tag set for a usage event / work unit from raw facts.
 *
 * Precedence (highest first):
 *  1. explicit session tags — a `session_tags` registration for the event's
 *     (source, session_id), passed in by the caller (which holds the store
 *     connection).
 *  2. rules — config.yaml `tags.rules:` (legacy `~/.blackbox/rules.yaml`):
 *     ordered list of `{match: {...}, tags: [...]}`; first rule whose
 *     conditions ALL hold wins. Match keys: cwd_glob + model (shell globs),
 *     source + project (exact).
 *  3. shipped defaults — pipeline worktree cwd (desktop workflow agents and
 *     legacy crew worktrees) → ["skeleton-crew", repo], oversight (desktop
 *     Captains, agents/ one-shots, legacy oversight dirs) → ["oversight"],
 *     transcript harnesses else → ["interactive", repo], no-cwd sources
 *     (litellm/push) → [source name].
 *
 * Raw facts stay immutable in usage_events, so the vocabulary is re-derivable
 * at any time via `npm run retag`.
 */

export interface TagFacts {
  source?: string | null;
  session_id?: string | null;
  cwd?: string | null;
  model?: string | null;
  project?: string | null;
}

export interface TagRule {
  match: Record<string, string>;
  tags: string[];
}

let rulesCache: { path: string; mtimeMs: number; rules: TagRule[] } | null = null;
let warned = false;

export function rulesPath(): string {
  return config.rulesPath();
}

/** Tests only: drop the parsed-rules cache. */
export function clearCache(): void {
  rulesCache = null;
  warned = false;
}

/**
 * Parsed, ordered rules. config.yaml `tags:` section wins wholesale; else the
 * legacy rules.yaml (cached on file mtime). Missing both → defaults only.
 */
export function rules(): TagRule[] {
  const fromConfig = tagRules();
  if (fromConfig !== null) return fromConfig;
  const path = rulesPath();
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(path).mtimeMs;
  } catch {
    return []; // normal "no custom vocabulary yet" state — silent
  }

  if (rulesCache && rulesCache.path === path && rulesCache.mtimeMs === mtimeMs) {
    return rulesCache.rules;
  }

  const parsed = parseRules(path);
  rulesCache = { path, mtimeMs, rules: parsed };
  return parsed;
}

function parseRules(path: string): TagRule[] {
  try {
    const doc = yaml.load(fs.readFileSync(path, "utf8"));
    if (!Array.isArray(doc)) {
      warnOnce(`rules file ${path} is not a YAML list — ignoring`);
      return [];
    }
    return doc
      .map((entry) => normalizeRule(entry))
      .filter((r): r is TagRule => r !== null);
  } catch (e) {
    warnOnce(`failed to parse rules file ${path}: ${e}`);
    return [];
  }
}

function normalizeRule(entry: unknown): TagRule | null {
  if (typeof entry !== "object" || entry === null) return null;
  const e = entry as { match?: unknown; tags?: unknown };
  if (typeof e.match !== "object" || e.match === null || !Array.isArray(e.tags)) return null;
  return {
    match: Object.fromEntries(
      Object.entries(e.match as Record<string, unknown>).map(([k, v]) => [k, String(v)]),
    ),
    tags: e.tags.map((t) => String(t)),
  };
}

function warnOnce(msg: string): void {
  if (!warned) {
    warned = true;
    console.warn(`Blackbox tags: ${msg}`);
  }
}

/**
 * Resolve tags for facts, optionally short-circuiting with explicit session
 * tags (a non-empty list wins at precedence tier 1).
 */
export function resolve(facts: TagFacts, sessionTags?: string[] | null): string[] {
  if (Array.isArray(sessionTags) && sessionTags.length > 0) return sessionTags;
  const matched = firstMatchingRule(rules(), facts);
  return matched ?? defaultTags(facts);
}

/**
 * Shipped-default tags: MODE + REPO, so every tag is a two-sided bucket
 * (usage and delivered SP share one lowercase vocabulary).
 */
export function defaultTags(facts: TagFacts): string[] {
  const cwd = facts.cwd;

  // Desktop Skeleton Crew profile: the desktop store's terminal records say
  // which run, repo and lane a workspace (or the session itself) belongs to;
  // the worktrees/<dir> name is only a last resort (billFold/ holds both
  // backend and iOS checkouts).
  const placed = typeof cwd === "string" ? desktopPlacement(cwd, facts.session_id) : null;
  if (placed !== null && typeof cwd === "string") {
    if (placed.lane === "oversight") return ["oversight"];
    const tag =
      (placed.repo_id ? aliasRepoId(placed.repo_id) : null) ??
      repoTagForCwd(cwd) ??
      (placed.dir ? aliasRepoId(placed.dir) : null);
    const mode = placed.lane === "pipeline" ? "skeleton-crew" : "interactive";
    return tag ? [mode, tag] : [mode];
  }

  // Legacy crew worktree: .../worktrees/{dir}/{wi}-{node} → pipeline mode +
  // the repo's canonical tag. The DIR doesn't identify the repo (billFold/
  // and OBD2/ interleave backend+ios WIs), so resolve in order: (1) the
  // legacy events.db WI→repo_id, when configured, (2) live git primary root
  // (existing worktrees), (3) dir-name alias (last resort).
  const worktreeFragment = crew().worktreeFragment;
  if (typeof cwd === "string" && cwd.includes(worktreeFragment)) {
    const rest = cwd.split(worktreeFragment).pop() ?? "";
    const [dir, segment] = rest.split("/");
    const repoId = segment ? crewWiRepoId(segment) : null;
    const tag =
      (repoId ? aliasRepoId(repoId) : null) ??
      repoTagForCwd(cwd) ??
      (dir ? aliasRepoId(dir) : null);
    return tag ? ["skeleton-crew", tag] : ["skeleton-crew"];
  }

  if (typeof cwd === "string" && isOversight(cwd)) return ["oversight"];

  // Transcript harnesses outside crew dirs are the operator's own sessions.
  // Sources with no cwd at all (litellm, push) can't be interactive-by-
  // location — default to the source name until a rule says better.
  const source = facts.source;
  if (
    typeof source === "string" &&
    !["claude", "codex", "antigravity", "skeleton-crew"].includes(source)
  ) {
    return [source];
  }

  const repoTag = repoTagForCwd(cwd);
  return repoTag ? ["interactive", repoTag] : ["interactive"];
}

function isOversight(cwd: string): boolean {
  return crew().oversightFragments.some((f) => cwd.includes(f));
}

function firstMatchingRule(ruleList: TagRule[], facts: TagFacts): string[] | null {
  for (const rule of ruleList) {
    if (ruleMatches(rule.match, facts)) return rule.tags;
  }
  return null;
}

function ruleMatches(match: Record<string, string>, facts: TagFacts): boolean {
  const entries = Object.entries(match);
  if (entries.length === 0) return false;
  return entries.every(([key, pattern]) => matchKey(key, pattern, facts));
}

function matchKey(key: string, pattern: string, facts: TagFacts): boolean {
  switch (key) {
    case "cwd_glob":
      return glob(pattern, facts.cwd);
    case "model":
      return glob(pattern, facts.model);
    case "source":
      return exact(pattern, facts.source);
    case "project":
      return exact(pattern, facts.project);
    default:
      return false; // unknown match keys never match (fail closed)
  }
}

function exact(value: string, fact: string | null | undefined): boolean {
  return typeof fact === "string" && value === fact;
}

function glob(pattern: string, fact: string | null | undefined): boolean {
  if (typeof fact !== "string") return false;
  return globRegex(pattern).test(fact);
}

// Shell-style glob (`*` any run, `?` any char) → anchored RegExp.
function globRegex(pattern: string): RegExp {
  const body = pattern
    .split("")
    .map((c) => (c === "*" ? ".*" : c === "?" ? "." : c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
    .join("");
  return new RegExp(`^${body}$`);
}
