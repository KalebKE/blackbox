import * as yaml from "../lib/yaml";
import type { ConfigTagRule, SourceName } from "../lib/config";

/**
 * Render a fully-commented ~/.blackbox/config.yaml. Single source of truth
 * for what `blackbox init` and `blackbox config migrate` write, and for the
 * shipped data/config.example.yaml. Values the caller doesn't supply render
 * as commented-out defaults so the file documents itself.
 */

export interface RenderInput {
  sources?: Partial<
    Record<SourceName, { path: string; enabled: boolean }>
  >;
  repos?: {
    include?: string[];
    exclude?: string[];
    since?: string | null;
    authors?: string[];
    names?: Record<string, string>;
    tag_aliases?: Record<string, string>;
  };
  modelAliases?: Record<string, string>;
  tagRules?: ConfigTagRule[];
  crewRoot?: string | null;
  /** Commented suggestion only (e.g. detected git email). */
  suggestedAuthor?: string | null;
  /** Non-default pointing policy renders an active points.mode. */
  pointsMode?: "estimate" | "constant" | "strict";
}

function inline(v: unknown): string {
  return yaml.dump(v, { flowLevel: 0, lineWidth: 200 }).trimEnd();
}

function block(v: unknown, indent: number): string {
  const pad = " ".repeat(indent);
  return yaml
    .dump(v, { lineWidth: 200 })
    .trimEnd()
    .split("\n")
    .map((l) => pad + l)
    .join("\n");
}

export function renderConfigYaml(input: RenderInput = {}): string {
  const s = input.sources ?? {};
  const r = input.repos ?? {};
  const lines: string[] = [];
  const push = (l = ""): void => {
    lines.push(l);
  };

  push("# blackbox configuration");
  push("# Docs: docs/SETUP.md in the blackbox repo — every key, its env override,");
  push("# and its default. Everything here is optional: a missing section falls");
  push("# back to the legacy split file (repos.yaml / rules.yaml / points.yaml)");
  push("# if present, else to shipped defaults. Env vars always win.");
  push();
  push("# --- Telemetry sources ------------------------------------------------");
  push("# Where each harness leaves its logs. Detected by `blackbox init`;");
  push("# `enabled: false` skips the scanner entirely.");
  const anySources = Object.keys(s).length > 0;
  push(anySources ? "sources:" : "# sources:");
  const srcDefaults: Record<string, { key: string; dflt: string }> = {
    claude: { key: "root", dflt: "~/.claude/projects" },
    codex: { key: "root", dflt: "~/.codex/sessions" },
    antigravity: { key: "root", dflt: "~/.gemini/antigravity-cli" },
    litellm: { key: "log", dflt: "~/.omega/blackbox-usage.jsonl" },
    lmstudio: { key: "logs", dflt: "~/.lmstudio/server-logs" },
  };
  for (const [name, meta] of Object.entries(srcDefaults)) {
    const probe = s[name as keyof typeof s];
    if (probe) {
      push(`  ${name}:`);
      push(`    ${meta.key}: ${inline(probe.path)}`);
      push(`    enabled: ${probe.enabled}`);
    } else {
      push(`  # ${name}:`);
      push(`  #   ${meta.key}: ${meta.dflt}`);
      push(`  #   enabled: true`);
    }
  }
  push();
  push("# --- Delivery tracking (git) ------------------------------------------");
  push("# Repos are auto-discovered from usage cwds; `include` pins repos with no");
  push("# interactive usage yet, `exclude` drops noisy ones. `names` gives a repo");
  push("# a display name when the directory basename is wrong or collides.");
  push("repos:");
  push(`  include: ${inline(r.include ?? [])}`);
  push(`  exclude: ${inline(r.exclude ?? [])}`);
  if (r.since) push(`  since: ${JSON.stringify(r.since)}  # backfill floor (ISO date)`);
  else push(`  # since: \"2026-01-01\"   # backfill floor (ISO date)`);
  if (r.authors && r.authors.length > 0) {
    push(`  authors: ${inline(r.authors)}  # author-email substring filter`);
  } else {
    push(`  # authors: [${input.suggestedAuthor ?? "me@example.com"}]  # commit-author filter (off = count all authors)`);
  }
  if (r.names && Object.keys(r.names).length > 0) {
    push("  names:");
    push(block(r.names, 4));
  } else {
    push("  # names:");
    push("  #   ~/work/app: app-backend");
    push("  #   ~/mobile/app: app-ios");
  }
  if (r.tag_aliases && Object.keys(r.tag_aliases).length > 0) {
    push("  tag_aliases:   # pipeline repo_id -> canonical repo tag");
    push(block(r.tag_aliases, 4));
  } else {
    push("  # tag_aliases:   # pipeline repo_id -> canonical repo tag");
    push("  #   billfold: billfold-backend");
  }
  push();
  push("# --- Models ------------------------------------------------------------");
  push("# aliases: collapse local deployment names to one canonical model");
  push("# (\"9b-1\", \"9b-test\" -> qwen/qwen3.5-9b). local_agents: usage from these");
  push("# agents costs $0 in reality — priced dollars show as \"Local Would-Cost\".");
  if (input.modelAliases && Object.keys(input.modelAliases).length > 0) {
    push("models:");
    push("  aliases:");
    push(block(input.modelAliases, 4));
    push("  local_agents: [lmstudio, ollama]");
  } else {
    push("# models:");
    push("#   aliases:");
    push("#     \"9b\": qwen/qwen3.5-9b");
    push("#   local_agents: [lmstudio, ollama]");
  }
  push();
  push("# --- Tag rules ---------------------------------------------------------");
  push("# Ordered, first-match-wins overrides for the default mode+repo tagging.");
  push("# Match keys: cwd_glob, model (shell globs); source, project (exact).");
  if (input.tagRules && input.tagRules.length > 0) {
    push("tags:");
    push("  rules:");
    push(block(input.tagRules, 4));
  } else {
    push("# tags:");
    push("#   rules:");
    push("#     - match: {cwd_glob: \"*/experiments/*\"}");
    push("#       tags: [experiments]");
  }
  push();
  push("# --- Story points ------------------------------------------------------");
  push("# Points are unitless — blackbox only divides tokens/$ by them. Explicit");
  push("# `**N SP**` markers and labels always win; `mode` decides the fallback:");
  push("#   estimate (default) — diff-size heuristic buckets");
  push("#   constant           — 1 point per delivery (pure tokens-per-delivery)");
  push("#   strict             — no fallback (0 SP, still tracked as a delivery)");
  push("# Ladder keys normally live in ~/.blackbox/points.yaml (written by");
  push("# `blackbox tune --write`); inline ladder keys here SHADOW that file.");
  if (input.pointsMode !== undefined && input.pointsMode !== "estimate") {
    push("points:");
    push(`  mode: ${input.pointsMode}`);
  } else {
    push("# points:");
    push("#   mode: estimate");
  }
  push("#   files_buckets: [[2, 1], [5, 2], [10, 3], [20, 5]]");
  push("#   lines_buckets: [[50, 1], [200, 2], [600, 3], [2000, 5]]");
  push("#   max_bucket: 8");
  push();
  push("# --- Integrations ------------------------------------------------------");
  push("# Skeleton Crew (optional): workflow data is read from the desktop server's");
  push("# profile (desktop_root; default ~/Library/Application Support/Skeleton Crew).");
  push("# root = the retired legacy pipeline's directory (classifies its history);");
  push("# legacy_events_db adds that pipeline's frozen store as history.");
  if (input.crewRoot) {
    push("integrations:");
    push("  skeleton_crew:");
    push(`    root: ${inline(input.crewRoot)}`);
  } else {
    push("# integrations:");
    push("#   skeleton_crew:");
    push("#     root: ~/.skeleton-crew");
  }
  push();
  push("# --- Judge (optional LLM-as-judge, explicit spend via `blackbox judge`) --");
  push("# judge:");
  push("#   url: http://localhost:4000/v1/chat/completions");
  push("#   model: gemini-flash");
  push();
  return lines.join("\n");
}
