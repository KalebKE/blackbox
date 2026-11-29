import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as yaml from "./yaml";
import { z } from "zod";

/**
 * Unified configuration — the single reader of `~/.blackbox/config.yaml`
 * (override: BLACKBOX_CONFIG) and the precedence chain every setting follows:
 *
 *   env var  >  config.yaml section  >  legacy split file  >  shipped default
 *
 * Legacy fallback is SECTION-level, not field-level: a `repos:` section in
 * config.yaml shadows repos.yaml entirely; an absent section falls back to
 * the legacy file exactly as before config.yaml existed. (`blackbox doctor`
 * reports shadowed legacy files.)
 *
 * Config must never crash the dashboard: a missing file is the normal state,
 * an invalid file warns once and behaves as absent.
 */

// -------------------------------------------------------------------
// Schema
// -------------------------------------------------------------------

const sourceSchema = z
  .object({
    root: z.string().optional(),
    log: z.string().optional(),
    logs: z.string().optional(),
    enabled: z.boolean().optional(),
  })
  .passthrough();

const configSchema = z
  .object({
    store: z
      .object({
        db: z.string().optional(),
        session_tags: z.string().optional(),
        agent_events: z.string().optional(),
      })
      .passthrough()
      .optional(),
    sources: z
      .object({
        claude: sourceSchema.optional(),
        codex: sourceSchema.optional(),
        litellm: sourceSchema.optional(),
        lmstudio: sourceSchema.optional(),
        antigravity: sourceSchema.optional(),
      })
      .passthrough()
      .optional(),
    repos: z
      .object({
        include: z.array(z.string()).optional(),
        exclude: z.array(z.string()).optional(),
        since: z.string().optional(),
        authors: z.array(z.string()).optional(),
        names: z.record(z.string(), z.string()).optional(),
        tag_aliases: z.record(z.string(), z.string()).optional(),
      })
      .passthrough()
      .optional(),
    models: z
      .object({
        aliases: z.record(z.string(), z.string()).optional(),
        local_agents: z.array(z.string()).optional(),
      })
      .passthrough()
      .optional(),
    // agent name -> plan id from the community catalog, e.g.
    //   subscriptions: { claude-code: claude-max-20x, codex: chatgpt-pro, antigravity: google-ai-ultra }
    subscriptions: z.record(z.string(), z.string()).optional(),
    // Delivery-credit weights by pipeline role (0..1). Implementing is
    // pinned at 1.0 — it is the unit the others are measured against.
    //   credit: { planning: 0.25, review: 0.25 }
    credit: z
      .object({ planning: z.number().optional(), review: z.number().optional() })
      .passthrough()
      .optional(),
    tags: z
      .object({
        rules: z
          .array(
            z.object({
              match: z.record(z.string(), z.string()),
              tags: z.array(z.string()),
            }),
          )
          .optional(),
      })
      .passthrough()
      .optional(),
    points: z.record(z.string(), z.unknown()).optional(),
    deliveries: z.record(z.string(), z.unknown()).optional(),
    team: z.record(z.string(), z.unknown()).optional(),
    pricing: z.object({ path: z.string().optional() }).passthrough().optional(),
    judge: z
      .object({
        url: z.string().optional(),
        key: z.string().optional(),
        model: z.string().optional(),
      })
      .passthrough()
      .optional(),
    agent_loop: z
      .object({
        bearer_token: z.string().optional(),
        allow_loopback_unauthenticated: z.boolean().optional(),
        otlp_max_body_bytes: z.number().int().positive().optional(),
      })
      .passthrough()
      .optional(),
    integrations: z
      .object({
        skeleton_crew: z
          .object({
            /** Desktop server profile (events.db, worktrees/, agents/). */
            desktop_root: z.string().optional(),
            /** Retired legacy pipeline root: its worktree/agent cwd fragments. */
            root: z.string().optional(),
            /** Retired legacy pipeline events.db — optional history, no default. */
            legacy_events_db: z.string().optional(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export type BlackboxConfig = z.infer<typeof configSchema>;

export interface AgentLoopApiConfig {
  bearerToken: string | null;
  allowLoopbackUnauthenticated: boolean;
  otlpMaxBodyBytes: number;
}

/** Authentication boundary for the independently deployable telemetry API. */
export function agentLoopApiConfig(): AgentLoopApiConfig {
  const cfg = loadConfig().agent_loop;
  const envBypass = process.env.BLACKBOX_AGENT_LOOP_ALLOW_LOOPBACK;
  const envMaxBody = Number(process.env.BLACKBOX_OTLP_MAX_BODY_BYTES);
  return {
    bearerToken:
      process.env.BLACKBOX_AGENT_LOOP_TOKEN?.trim() || cfg?.bearer_token?.trim() || null,
    allowLoopbackUnauthenticated:
      envBypass === undefined
        ? (cfg?.allow_loopback_unauthenticated ?? false)
        : !["0", "false", "no", "off"].includes(envBypass.trim().toLowerCase()),
    otlpMaxBodyBytes:
      Number.isSafeInteger(envMaxBody) && envMaxBody > 0
        ? envMaxBody
        : (cfg?.otlp_max_body_bytes ?? 64 * 1024 * 1024),
  };
}

/**
 * A section key whose children are all commented out parses as null
 * (`sources:` with nothing under it). Treat null sections as absent instead
 * of failing validation.
 */
function stripNullSections(doc: unknown): unknown {
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) return doc ?? {};
  return Object.fromEntries(Object.entries(doc).filter(([, v]) => v !== null));
}

// -------------------------------------------------------------------
// Loading (mtime-cached; invalid → warn once + {})
// -------------------------------------------------------------------

let cache: { path: string; mtimeMs: number; config: BlackboxConfig } | null = null;
let warned = false;

export function configPath(): string {
  return process.env.BLACKBOX_CONFIG ?? path.join(os.homedir(), ".blackbox", "config.yaml");
}

/** Tests only. */
export function clearConfigCache(): void {
  cache = null;
  warned = false;
}

function warnOnce(msg: string): void {
  if (!warned) {
    warned = true;
    console.warn(`Blackbox config: ${msg}`);
  }
}

export function loadConfig(): BlackboxConfig {
  const p = configPath();
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(p).mtimeMs;
  } catch {
    return {}; // no config.yaml — the normal pre-init state
  }
  if (cache && cache.path === p && cache.mtimeMs === mtimeMs) return cache.config;

  let config: BlackboxConfig = {};
  try {
    const doc = yaml.load(fs.readFileSync(p, "utf8"));
    const parsed = configSchema.safeParse(stripNullSections(doc));
    if (parsed.success) {
      config = parsed.data;
    } else {
      warnOnce(`${p} failed validation — ignoring it: ${parsed.error.issues[0]?.message}`);
    }
  } catch (e) {
    warnOnce(`failed to parse ${p} — ignoring it: ${e}`);
  }
  cache = { path: p, mtimeMs, config };
  return config;
}

// -------------------------------------------------------------------
// Shared path helpers (canonical home for these — previously duplicated)
// -------------------------------------------------------------------

export function expandHome(p: string): string {
  return p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p;
}

export function realOrSelf(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

// -------------------------------------------------------------------
// Path accessors: env > config.yaml > default
// -------------------------------------------------------------------

const home = os.homedir();

function resolvePath(env: string | undefined, cfg: string | undefined, dflt: string): string {
  return env ?? (cfg !== undefined ? expandHome(cfg) : dflt);
}

export const paths = {
  storeDb: (): string =>
    resolvePath(
      process.env.BLACKBOX_STORE_DB,
      loadConfig().store?.db,
      path.join(home, ".blackbox", "blackbox.db"),
    ),
  sessionTags: (): string =>
    resolvePath(
      process.env.BLACKBOX_SESSION_TAGS,
      loadConfig().store?.session_tags,
      path.join(home, ".blackbox", "session-tags.jsonl"),
    ),
  /** Hook-dropped agent lifecycle events (hooks/blackbox_hook.py). */
  agentEvents: (): string =>
    resolvePath(
      process.env.BLACKBOX_AGENT_EVENTS,
      loadConfig().store?.agent_events,
      path.join(home, ".blackbox", "agent-events.jsonl"),
    ),
  /** The Skeleton Crew DESKTOP server's store (workflow runs + terminals). */
  eventsDb: (): string =>
    process.env.BLACKBOX_EVENTS_DB ?? path.join(desktopRoot(), "events.db"),
  /**
   * The retired legacy pipeline store (`~/.skeleton-crew/events.db`, frozen
   * 2026-11-28). Optional history only — null unless configured.
   */
  legacyEventsDb: (): string | null => {
    const configured = loadConfig().integrations?.skeleton_crew?.legacy_events_db;
    return process.env.BLACKBOX_LEGACY_EVENTS_DB ?? (configured !== undefined ? expandHome(configured) : null);
  },
  claudeRoot: (): string =>
    resolvePath(
      process.env.BLACKBOX_CLAUDE_ROOT,
      loadConfig().sources?.claude?.root,
      path.join(home, ".claude", "projects"),
    ),
  codexRoot: (): string =>
    resolvePath(
      process.env.BLACKBOX_CODEX_ROOT,
      loadConfig().sources?.codex?.root,
      path.join(home, ".codex", "sessions"),
    ),
  /** Google Antigravity CLI (`agy`) state: conversations/<id>.db + summaries. */
  antigravityRoot: (): string =>
    resolvePath(
      process.env.BLACKBOX_ANTIGRAVITY_ROOT,
      loadConfig().sources?.antigravity?.root,
      path.join(home, ".gemini", "antigravity-cli"),
    ),
  litellmLog: (): string =>
    resolvePath(
      process.env.BLACKBOX_LITELLM_LOG,
      loadConfig().sources?.litellm?.log,
      path.join(home, ".omega", "blackbox-usage.jsonl"),
    ),
  lmstudioLogs: (): string =>
    resolvePath(
      process.env.BLACKBOX_LMSTUDIO_LOGS,
      loadConfig().sources?.lmstudio?.logs,
      path.join(home, ".lmstudio", "server-logs"),
    ),
  rulesFile: (): string =>
    process.env.BLACKBOX_RULES ?? path.join(home, ".blackbox", "rules.yaml"),
  pointsFile: (): string =>
    process.env.BLACKBOX_POINTS ?? path.join(home, ".blackbox", "points.yaml"),
  reposFile: (): string =>
    process.env.BLACKBOX_REPOS ?? path.join(home, ".blackbox", "repos.yaml"),
  /** Cached copy of the upstream community pricing DB (see pricing-sync). */
  pricingCacheFile: (): string =>
    process.env.BLACKBOX_PRICING_CACHE ??
    path.join(home, ".blackbox", "litellm-prices.json"),
  /** Cached, pre-converted copy of OpenRouter's public models API. */
  openrouterCacheFile: (): string =>
    process.env.BLACKBOX_OPENROUTER_CACHE ??
    path.join(process.env.BLACKBOX_HOME ?? path.join(home, ".blackbox"), "openrouter-prices.json"),
  /** Cached copy of the community subscription-plan catalog. */
  subscriptionCacheFile: (): string =>
    process.env.BLACKBOX_SUBS_CACHE ??
    path.join(process.env.BLACKBOX_HOME ?? path.join(home, ".blackbox"), "subscription-plans.json"),
  pricingFile: (): string =>
    resolvePath(
      process.env.BLACKBOX_PRICING,
      loadConfig().pricing?.path !== undefined
        ? path.resolve(process.cwd(), expandHome(loadConfig().pricing!.path!))
        : undefined,
      path.join(process.env.BLACKBOX_PACKAGE_ROOT ?? process.cwd(), "data", "pricing.yaml"),
    ),
};

// -------------------------------------------------------------------
// Section accessors (with section-level legacy fallback)
// -------------------------------------------------------------------

export interface ReposSection {
  include: string[];
  exclude: string[];
  since: string | null;
  authors: string[];
  names: Map<string, string>; // realpath -> display name
  tagAliases: Record<string, string>; // lowercase crew repo_id -> canonical tag
}

function legacyReposDoc(): Record<string, unknown> | null {
  try {
    const doc = yaml.load(fs.readFileSync(paths.reposFile(), "utf8"));
    return typeof doc === "object" && doc !== null ? (doc as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function namesMap(raw: unknown): Map<string, string> {
  const names = new Map<string, string>();
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      names.set(realOrSelf(expandHome(k)), String(v));
    }
  }
  return names;
}

function aliasMap(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      out[k.toLowerCase()] = String(v).toLowerCase();
    }
  }
  return out;
}

function sectionFromLegacyDoc(legacy: Record<string, unknown> | null): ReposSection {
  const list = (v: unknown): string[] =>
    Array.isArray(v) ? v.map((x) => expandHome(String(x))) : [];
  return {
    include: list(legacy?.include),
    exclude: list(legacy?.exclude),
    since: typeof legacy?.since === "string" ? legacy.since : null,
    authors: Array.isArray(legacy?.authors) ? legacy.authors.map(String) : [],
    names: namesMap(legacy?.names),
    tagAliases: aliasMap(legacy?.tag_aliases),
  };
}

/** Read a specific legacy-format repos.yaml (tests / explicit overrides). */
export function legacyReposSection(filePath: string): ReposSection {
  let doc: unknown = null;
  try {
    doc = yaml.load(fs.readFileSync(filePath, "utf8"));
  } catch {
    // absent → empty section
  }
  return sectionFromLegacyDoc(
    typeof doc === "object" && doc !== null ? (doc as Record<string, unknown>) : null,
  );
}

/** Repo config: config.yaml `repos:` section, else legacy repos.yaml. */
export function reposSection(): ReposSection {
  const cfg = loadConfig().repos;
  if (cfg !== undefined) {
    return {
      include: (cfg.include ?? []).map(expandHome),
      exclude: (cfg.exclude ?? []).map(expandHome),
      since: cfg.since ?? null,
      authors: cfg.authors ?? [],
      names: namesMap(cfg.names),
      tagAliases: aliasMap(cfg.tag_aliases),
    };
  }
  return sectionFromLegacyDoc(legacyReposDoc());
}

/** Model alias map: config.yaml `models:` section, else legacy repos.yaml `model_aliases:`. */
export function modelAliases(): Record<string, string> {
  const cfg = loadConfig().models;
  if (cfg !== undefined) {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(cfg.aliases ?? {})) out[k] = String(v);
    return out;
  }
  const legacy = legacyReposDoc();
  const out: Record<string, string> = {};
  if (typeof legacy?.model_aliases === "object" && legacy.model_aliases !== null) {
    for (const [k, v] of Object.entries(legacy.model_aliases as Record<string, unknown>)) {
      out[k] = String(v);
    }
  }
  return out;
}

const AGENT_NAME = /^[a-z0-9._-]+$/;
const DEFAULT_LOCAL_AGENTS = ["lmstudio", "ollama"];

/**
 * Agents whose usage costs $0 in reality (priced dollars are shadow).
 * Names are interpolated into SQL literals, so they're strictly validated.
 */
export function localAgents(): string[] {
  const cfg = loadConfig().models?.local_agents;
  const list = cfg ?? DEFAULT_LOCAL_AGENTS;
  const valid = list.filter((a) => AGENT_NAME.test(a));
  if (valid.length !== list.length) {
    warnOnce(`models.local_agents entries must match ${AGENT_NAME} — invalid ones ignored`);
  }
  return valid.length > 0 ? valid : DEFAULT_LOCAL_AGENTS;
}

/**
 * Which flat-fee plan each agent runs on, from config.yaml `subscriptions:`.
 * Agent names are validated like local_agents; plan ids are free-form and
 * resolved against the cached community catalog at read time.
 */
export function subscriptionPlans(): Record<string, string> {
  const cfg = loadConfig().subscriptions;
  if (!cfg) return {};
  const out: Record<string, string> = {};
  for (const [agent, plan] of Object.entries(cfg)) {
    if (AGENT_NAME.test(agent) && typeof plan === "string" && plan.length > 0) out[agent] = plan;
    else warnOnce(`subscriptions.${agent} ignored — agent must match ${AGENT_NAME}`);
  }
  return out;
}

export interface ConfigTagRule {
  match: Record<string, string>;
  tags: string[];
}

/** Tag rules from config.yaml `tags:` section, or null → caller falls back to rules.yaml. */
export function tagRules(): ConfigTagRule[] | null {
  const cfg = loadConfig().tags;
  if (cfg === undefined) return null;
  return cfg.rules ?? [];
}

/** Inline `points:` section (raw, caller validates), or null. */
export function pointsSection(): Record<string, unknown> | null {
  return loadConfig().points ?? null;
}

export type PointsMode = "estimate" | "constant" | "strict";
const POINTS_MODES: PointsMode[] = ["estimate", "constant", "strict"];

/**
 * Pointing policy — what happens when a delivery has no explicit marker or
 * label: estimate (diff-size heuristic), constant (1 point per delivery),
 * or strict (0 points, method "none"). Config-only (`points.mode`); the
 * BLACKBOX_POINTS env var is a ladder-file path and does not carry mode.
 */
export function pointsMode(): PointsMode {
  const raw = loadConfig().points?.mode;
  if (raw === undefined) return "estimate";
  if (POINTS_MODES.includes(raw as PointsMode)) return raw as PointsMode;
  warnOnce(`points.mode ${JSON.stringify(raw)} is not one of ${POINTS_MODES.join("/")} — using estimate`);
  return "estimate";
}

export function judgeConfig(): { url: string; key: string | null; model: string } {
  const cfg = loadConfig().judge;
  return {
    url:
      process.env.BLACKBOX_JUDGE_URL ??
      cfg?.url ??
      "http://localhost:4000/v1/chat/completions",
    key: process.env.BLACKBOX_JUDGE_KEY ?? cfg?.key ?? null,
    model: cfg?.model ?? "gemini-flash",
  };
}

export type SourceName = "claude" | "codex" | "antigravity" | "litellm" | "lmstudio";

/** Every scanner a config can enable or disable, in scan order. */
export const SOURCE_NAMES: SourceName[] = ["claude", "codex", "antigravity", "litellm", "lmstudio"];

/** Whether a scanner should run. Default true; config.yaml can disable. */
export function sourceEnabled(name: SourceName): boolean {
  return loadConfig().sources?.[name]?.enabled ?? true;
}

export interface CreditWeights {
  planning: number;
  review: number;
}

const DEFAULT_CREDIT: CreditWeights = { planning: 0.25, review: 0.25 };

/**
 * Delivery-credit weights for non-implementing pipeline roles. Implementing
 * work (and anything without a role — interactive sessions, roleless
 * sources) is always 1.0; these scale the planning-ish and review-ish nodes.
 * Out-of-range values warn once and fall back, like every other accessor.
 */
export function creditWeights(): CreditWeights {
  const cfg = loadConfig().credit;
  const pick = (v: number | undefined, name: string, dflt: number): number => {
    if (v === undefined) return dflt;
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1) {
      warnOnce(`credit.${name} must be between 0 and 1 — using default ${dflt}`);
      return dflt;
    }
    return v;
  };
  return {
    planning: pick(cfg?.planning, "planning", DEFAULT_CREDIT.planning),
    review: pick(cfg?.review, "review", DEFAULT_CREDIT.review),
  };
}

export interface CrewIntegration {
  /** Legacy pipeline root (retired 2026-11-28; its paths still classify history). */
  root: string;
  worktreeFragment: string; // "/<basename>/worktrees/" — substring match on cwd
  oversightFragments: string[];
  /** Desktop server profile root and the directories its agents run in. */
  desktopRoot: string;
  desktopWorktrees: string;
  desktopAgents: string;
}

/**
 * The desktop server's profile directory: config.yaml
 * `integrations.skeleton_crew.desktop_root`, else Skeleton Crew's own default
 * (`desktopProfileRoot`): `~/Library/Application Support/Skeleton Crew` on
 * macOS, `~/.local/state/skeleton-crew` elsewhere. Crew's
 * CREW_DESKTOP_DATA_DIR is deliberately NOT inherited: a shell pointed at a
 * dev profile must not silently repoint the analytics.
 */
export function desktopRoot(): string {
  const configured = loadConfig().integrations?.skeleton_crew?.desktop_root;
  if (configured !== undefined) return expandHome(configured);
  return process.platform === "darwin"
    ? path.join(home, "Library", "Application Support", "Skeleton Crew")
    : path.join(home, ".local", "state", "skeleton-crew");
}

/**
 * Skeleton-crew integration paths. Legacy matching uses "/<basename>/…"
 * fragments (not full prefixes) to stay robust under symlinked homedirs,
 * preserving the original literal behavior for the default root. Desktop
 * paths are full prefixes (see crew-workflows.ts) — the profile directory
 * name is not distinctive enough to match as a fragment.
 */
export function crew(): CrewIntegration {
  const root = expandHome(
    loadConfig().integrations?.skeleton_crew?.root ?? path.join(home, ".skeleton-crew"),
  );
  const base = path.basename(root);
  const desktop = desktopRoot();
  return {
    root,
    worktreeFragment: `/${base}/worktrees/`,
    oversightFragments: [`/${base}/agents`, `/${base}/admiral`, `/${base}/monitor`],
    desktopRoot: desktop,
    desktopWorktrees: path.join(desktop, "worktrees"),
    desktopAgents: path.join(desktop, "agents"),
  };
}

// -------------------------------------------------------------------
// Provenance (for `blackbox config`)
// -------------------------------------------------------------------

export interface ResolvedKey {
  key: string;
  value: string;
  source: "env" | "config" | "legacy" | "default";
}

/** Effective settings with where each came from — the `blackbox config` payload. */
export function resolvedConfig(): ResolvedKey[] {
  const cfg = loadConfig();
  const legacyRepos = legacyReposDoc();
  const pathKey = (
    key: string,
    env: string,
    cfgVal: string | undefined,
    value: string,
  ): ResolvedKey => ({
    key,
    value,
    source: process.env[env] !== undefined ? "env" : cfgVal !== undefined ? "config" : "default",
  });

  const out: ResolvedKey[] = [
    pathKey("store.db", "BLACKBOX_STORE_DB", cfg.store?.db, paths.storeDb()),
    pathKey("store.session_tags", "BLACKBOX_SESSION_TAGS", cfg.store?.session_tags, paths.sessionTags()),
    pathKey(
      "store.agent_events",
      "BLACKBOX_AGENT_EVENTS",
      cfg.store?.agent_events,
      paths.agentEvents(),
    ),
    pathKey("sources.claude.root", "BLACKBOX_CLAUDE_ROOT", cfg.sources?.claude?.root, paths.claudeRoot()),
    pathKey("sources.codex.root", "BLACKBOX_CODEX_ROOT", cfg.sources?.codex?.root, paths.codexRoot()),
    pathKey(
      "sources.antigravity.root",
      "BLACKBOX_ANTIGRAVITY_ROOT",
      cfg.sources?.antigravity?.root,
      paths.antigravityRoot(),
    ),
    pathKey("sources.litellm.log", "BLACKBOX_LITELLM_LOG", cfg.sources?.litellm?.log, paths.litellmLog()),
    pathKey("sources.lmstudio.logs", "BLACKBOX_LMSTUDIO_LOGS", cfg.sources?.lmstudio?.logs, paths.lmstudioLogs()),
    {
      key: "integrations.skeleton_crew.desktop_root",
      value: desktopRoot(),
      source: cfg.integrations?.skeleton_crew?.desktop_root !== undefined ? "config" : "default",
    },
    pathKey("skeleton_crew events.db", "BLACKBOX_EVENTS_DB", cfg.integrations?.skeleton_crew?.desktop_root, paths.eventsDb()),
    {
      key: "integrations.skeleton_crew.root",
      value: crew().root,
      source: cfg.integrations?.skeleton_crew?.root !== undefined ? "config" : "default",
    },
    pathKey(
      "integrations.skeleton_crew.legacy_events_db",
      "BLACKBOX_LEGACY_EVENTS_DB",
      cfg.integrations?.skeleton_crew?.legacy_events_db,
      paths.legacyEventsDb() ?? "(not configured)",
    ),
    pathKey("pricing.path", "BLACKBOX_PRICING", cfg.pricing?.path, paths.pricingFile()),
  ];
  for (const name of SOURCE_NAMES) {
    out.push({
      key: `sources.${name}.enabled`,
      value: String(sourceEnabled(name)),
      source: cfg.sources?.[name]?.enabled !== undefined ? "config" : "default",
    });
  }
  out.push({
    key: "repos",
    value: `${reposSection().include.length} include, ${reposSection().names.size} names`,
    source: cfg.repos !== undefined ? "config" : legacyRepos !== null ? "legacy" : "default",
  });
  out.push({
    key: "models.aliases",
    value: `${Object.keys(modelAliases()).length} aliases`,
    source:
      cfg.models !== undefined
        ? "config"
        : legacyRepos?.model_aliases !== undefined
          ? "legacy"
          : "default",
  });
  out.push({
    key: "models.local_agents",
    value: localAgents().join(","),
    source: cfg.models?.local_agents !== undefined ? "config" : "default",
  });
  out.push({
    key: "tags.rules",
    value:
      tagRules() !== null
        ? `${tagRules()!.length} rules (config)`
        : fs.existsSync(paths.rulesFile())
          ? "rules.yaml (legacy)"
          : "defaults only",
    source: cfg.tags !== undefined ? "config" : fs.existsSync(paths.rulesFile()) ? "legacy" : "default",
  });
  out.push({
    key: "points",
    value:
      process.env.BLACKBOX_POINTS !== undefined
        ? paths.pointsFile()
        : cfg.points !== undefined
          ? "inline (config)"
          : fs.existsSync(paths.pointsFile())
            ? "points.yaml (legacy)"
            : "shipped defaults",
    source:
      process.env.BLACKBOX_POINTS !== undefined
        ? "env"
        : cfg.points !== undefined
          ? "config"
          : fs.existsSync(paths.pointsFile())
            ? "legacy"
            : "default",
  });
  const j = judgeConfig();
  out.push({
    key: "judge.url",
    value: j.url,
    source:
      process.env.BLACKBOX_JUDGE_URL !== undefined
        ? "env"
        : cfg.judge?.url !== undefined
          ? "config"
          : "default",
  });
  return out;
}

/** Direct file validation for doctor/init (bypasses the ignore-on-error cache). */
export function validateConfigFile(filePath?: string): {
  exists: boolean;
  valid: boolean;
  errors: string[];
} {
  const p = filePath ?? configPath();
  if (!fs.existsSync(p)) return { exists: false, valid: true, errors: [] };
  try {
    const doc = yaml.load(fs.readFileSync(p, "utf8"));
    const parsed = configSchema.safeParse(stripNullSections(doc));
    if (parsed.success) return { exists: true, valid: true, errors: [] };
    return {
      exists: true,
      valid: false,
      errors: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
    };
  } catch (e) {
    return { exists: true, valid: false, errors: [String(e)] };
  }
}

/** Legacy files shadowed by config.yaml sections (for doctor). */
export function shadowedLegacyFiles(): string[] {
  const cfg = loadConfig();
  const out: string[] = [];
  const reposLegacy = fs.existsSync(paths.reposFile());
  if (reposLegacy && (cfg.repos !== undefined || cfg.models !== undefined)) {
    out.push(paths.reposFile());
  }
  if (fs.existsSync(paths.rulesFile()) && cfg.tags !== undefined) out.push(paths.rulesFile());
  if (
    fs.existsSync(paths.pointsFile()) &&
    cfg.points !== undefined &&
    process.env.BLACKBOX_POINTS === undefined
  ) {
    out.push(paths.pointsFile());
  }
  return out;
}
