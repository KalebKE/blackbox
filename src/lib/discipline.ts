import { withStore } from "./store";
import { qualityByModel } from "./crew-queries";

/**
 * Per-model discipline telemetry: does a model actually think and research
 * when asked, or guess from memory?
 *
 * Reads the canonical store (usage_events v3 columns + session_behavior)
 * plus qualityByModel (events.db, read-only) for the outcome anchors. Every
 * signal here is hard telemetry — a fact about the session contract, never a
 * vocabulary proxy.
 *
 * Harness scoping uses the `agent` column ("codex" / "claude-code"), NOT the
 * attributed `source` — pipeline codex work is stored under
 * source="skeleton-crew", so source cannot identify the harness.
 *
 * Thresholds (UI-owned — documented here, deliberately NOT applied):
 *  - reasoning share floor 0.05 — high/xhigh effort delivering below this is
 *    a refusal
 *  - thinking depth ≥2000 chars/turn healthy, <600 critical (claude-code
 *    #42796, r=0.971)
 *  - edits-without-read bands: 6% healthy anchor, 34% guessing anchor
 */

export type DisciplineWindow = number | "all";

const EFFORTS = ["low", "medium", "high", "xhigh"] as const;

function windowClause(col: string, window: DisciplineWindow): { clause: string; binds: string[] } {
  if (window === "all") return { clause: "", binds: [] };
  const cutoff = new Date(Date.now() - window * 86_400_000).toISOString();
  return { clause: `WHERE ${col} >= ?`, binds: [cutoff] };
}

function andWhere(clause: string, pred: string): string {
  if (clause === "") return `WHERE ${pred}`;
  return `${clause} AND ${pred}`;
}

export interface ReasoningCell {
  share: number | null;
  n: number;
}

export interface ReasoningByEffort {
  cols: string[];
  rows: { model: string; cells: ReasoningCell[] }[];
}

/**
 * Reasoning share per codex model × requested effort:
 * SUM(reasoning) / SUM(reasoning + output) per cell, null when empty. Rows
 * sorted by volume. A leading "unspecified" column appears only when events
 * with no recorded effort exist in the window (pre-v3 history).
 */
export function reasoningByEffort(
  window: DisciplineWindow = "all",
  dbPath?: string,
): ReasoningByEffort {
  return withStore((db) => {
    const { clause, binds } = windowClause("ts", window);
    const where = andWhere(clause, "agent = 'codex' AND model IS NOT NULL");
    const rows = db
      .prepare(
        `SELECT model, requested_effort AS effort, COUNT(*) AS n,
                COALESCE(SUM(reasoning_tokens), 0) AS reasoning,
                COALESCE(SUM(output_tokens), 0) AS output
         FROM usage_events
         ${where}
         GROUP BY model, requested_effort`,
      )
      .all(...binds) as {
      model: string;
      effort: string | null;
      n: number;
      reasoning: number;
      output: number;
    }[];

    const hasUnspecified = rows.some((r) => r.effort == null);
    const cols: string[] = hasUnspecified ? ["unspecified", ...EFFORTS] : [...EFFORTS];

    const byModel = new Map<string, typeof rows>();
    for (const r of rows) {
      const list = byModel.get(r.model) ?? [];
      list.push(r);
      byModel.set(r.model, list);
    }

    const modelRows = [...byModel.entries()]
      .map(([model, cells]) => {
        const byEffort = new Map(cells.map((c) => [c.effort ?? "unspecified", c]));
        return {
          model,
          total: cells.reduce((s, c) => s + c.n, 0),
          cells: cols.map((col) => {
            const c = byEffort.get(col);
            if (!c) return { share: null, n: 0 };
            const denom = c.reasoning + c.output;
            return { share: denom > 0 ? c.reasoning / denom : null, n: c.n };
          }),
        };
      })
      .sort((a, b) => b.total - a.total)
      .map(({ model, cells }) => ({ model, cells }));

    return { cols, rows: modelRows };
  }, dbPath);
}

export interface ThinkingPoint {
  model: string;
  ratio: number;
  depth: number;
  /** True when the model thinks but its text is redacted — depth unmeasurable. */
  redacted: boolean;
  /**
   * Token-differential depth ESTIMATE for redacted models (chars-equivalent):
   * (avg output tokens on thinking turns − avg on plain turns) × ~3.7
   * chars/token. Confounded upward (complex turns have thinking AND longer
   * answers) — an order-of-magnitude signal, never ground truth.
   */
  depth_est: number | null;
  n: number;
}

/**
 * Per claude model: ratio = share of assistant turns with a thinking block
 * (0..1), depth = average chars per thinking turn, over events where the
 * thinking facts were captured. Newer harness versions redact thinking text
 * (signature only), so `redacted` marks models whose ratio is real but whose
 * depth reads 0 for lack of text — the UI must not plot those as
 * critically-shallow.
 */
export function thinkingPoints(window: DisciplineWindow = "all", dbPath?: string): ThinkingPoint[] {
  return withStore((db) => {
    const { clause, binds } = windowClause("ts", window);
    const where = andWhere(
      clause,
      "agent = 'claude-code' AND thinking_turns IS NOT NULL AND model IS NOT NULL",
    );
    const rows = db
      .prepare(
        `SELECT model, COUNT(*) AS n,
                COALESCE(SUM(thinking_turns), 0) AS turns,
                COALESCE(SUM(thinking_chars), 0) AS chars,
                AVG(CASE WHEN thinking_turns = 1 THEN output_tokens END) AS think_out,
                AVG(CASE WHEN thinking_turns = 0 THEN output_tokens END) AS plain_out
         FROM usage_events
         ${where}
         GROUP BY model`,
      )
      .all(...binds) as {
      model: string;
      n: number;
      turns: number;
      chars: number;
      think_out: number | null;
      plain_out: number | null;
    }[];

    const CHARS_PER_TOKEN = 3.7;
    return rows
      .map((r) => {
        const redacted = r.turns > 0 && r.chars === 0;
        const delta = (r.think_out ?? 0) - (r.plain_out ?? 0);
        return {
          model: r.model,
          ratio: r.n > 0 ? r.turns / r.n : 0,
          depth: Math.round(r.chars / Math.max(r.turns, 1)),
          redacted,
          depth_est: redacted && delta > 0 ? Math.round(delta * CHARS_PER_TOKEN) : null,
          n: r.n,
        };
      })
      .sort((a, b) => b.n - a.n);
  }, dbPath);
}

export interface IntensityRow {
  model: string;
  harness: string;
  /** reasoning tokens ÷ all output tokens (thinking included), 0..1. */
  share: number;
  /** claude rows: share reconstructed from the output-token differential. */
  estimated: boolean;
  n: number;
}

/**
 * Unified reasoning-intensity scale across harnesses. Codex: exact
 * (reasoning ÷ (reasoning + output), billed token counts). Claude: ESTIMATED
 * — thinking is billed inside output_tokens, so per-turn thinking ≈
 * avg(output | thinking turn) − avg(output | plain turn); share =
 * (delta × thinking turns) ÷ total output. Same denominator semantics, so
 * the two are commensurable — but estimates stay marked.
 */
export function reasoningIntensity(
  window: DisciplineWindow = "all",
  dbPath?: string,
): IntensityRow[] {
  return withStore((db) => {
    const { clause, binds } = windowClause("ts", window);
    const out: IntensityRow[] = [];

    // Harnesses with an exact reasoning-token split (measured, solid bars).
    const measured = db
      .prepare(
        `SELECT agent, model, COUNT(*) AS n,
                COALESCE(SUM(reasoning_tokens), 0) AS r,
                COALESCE(SUM(output_tokens), 0) AS o
         FROM usage_events
         ${andWhere(clause, "agent IN ('codex', 'lmstudio') AND model IS NOT NULL")}
         GROUP BY agent, model`,
      )
      .all(...binds) as { agent: string; model: string; n: number; r: number; o: number }[];
    for (const c of measured) {
      if (c.r + c.o === 0) continue;
      out.push({
        model: c.model,
        harness: c.agent,
        share: c.r / (c.r + c.o),
        estimated: false,
        n: c.n,
      });
    }

    const claude = db
      .prepare(
        `SELECT model, COUNT(*) AS n,
                COALESCE(SUM(thinking_turns), 0) AS turns,
                COALESCE(SUM(output_tokens), 0) AS o,
                AVG(CASE WHEN thinking_turns = 1 THEN output_tokens END) AS think_out,
                AVG(CASE WHEN thinking_turns = 0 THEN output_tokens END) AS plain_out
         FROM usage_events
         ${andWhere(clause, "agent = 'claude-code' AND thinking_turns IS NOT NULL AND model IS NOT NULL")}
         GROUP BY model`,
      )
      .all(...binds) as {
      model: string;
      n: number;
      turns: number;
      o: number;
      think_out: number | null;
      plain_out: number | null;
    }[];
    for (const c of claude) {
      if (c.o === 0 || c.turns === 0) continue;
      const delta = Math.max((c.think_out ?? 0) - (c.plain_out ?? 0), 0);
      out.push({
        model: c.model,
        harness: "claude",
        share: Math.min((delta * c.turns) / c.o, 1),
        estimated: true,
        n: c.n,
      });
    }

    return out.sort((a, b) => b.share - a.share);
  }, dbPath);
}

export interface EditsRow {
  model: string;
  source: string;
  pct: number;
  n: number;
}

/**
 * Edits-without-prior-read percentage per (model, source) from
 * session_behavior (sessions whose latest activity falls in the window).
 * n is total edits observed — treat small n as low-sample.
 */
export function editsRows(window: DisciplineWindow = "all", dbPath?: string): EditsRow[] {
  return withStore((db) => {
    const { clause, binds } = windowClause("last_ts", window);
    const where = andWhere(clause, "model IS NOT NULL");
    const rows = db
      .prepare(
        `SELECT model, source,
                COALESCE(SUM(edits_total), 0) AS total,
                COALESCE(SUM(edits_wo_read), 0) AS wo_read
         FROM session_behavior
         ${where}
         GROUP BY model, source`,
      )
      .all(...binds) as { model: string; source: string; total: number; wo_read: number }[];

    return rows
      .map((r) => ({
        model: r.model,
        source: r.source,
        pct: (100 * r.wo_read) / Math.max(r.total, 1),
        n: r.total,
      }))
      .sort((a, b) => b.n - a.n);
  }, dbPath);
}

export interface OutcomeRow {
  model: string;
  review_pass_rate: number | null;
  ci_pass_rate: number | null;
  rework: number;
}

/**
 * Review/CI pass rates + rework per model (crew runs only) — the calibration
 * target: process signals earn their place only by correlating with these.
 * rework = review failures + CI failures.
 */
export function outcomeRows(windowDays = 14, eventsDbPath?: string): OutcomeRow[] {
  return qualityByModel(windowDays, eventsDbPath).map((q) => ({
    model: q.model,
    review_pass_rate: q.review_pass_rate,
    ci_pass_rate: q.ci_pass_rate,
    rework: q.review_fail + q.ci_fail,
  }));
}

export type SignalAvailability = "yes" | "no" | "partial";

export interface CoverageEntry {
  source: string;
  signals: {
    reasoning_share: SignalAvailability;
    thinking_depth: SignalAvailability;
    edits_wo_read: SignalAvailability;
    outcomes: SignalAvailability;
  };
  reasons: Partial<Record<keyof CoverageEntry["signals"], string>>;
}

/**
 * Which signal each source can report — a rating that doesn't say which
 * signal it rests on will mislead. Static by construction: coverage is a
 * property of the harness formats, not of data volume.
 */
export function coverageMatrix(): CoverageEntry[] {
  return [
    {
      source: "claude",
      signals: {
        reasoning_share: "no",
        thinking_depth: "partial",
        edits_wo_read: "yes",
        outcomes: "yes",
      },
      reasons: {
        reasoning_share: "folded into output tokens",
        thinking_depth: "text redacted in newer harness versions — presence only",
      },
    },
    {
      source: "codex",
      signals: { reasoning_share: "yes", thinking_depth: "no", edits_wo_read: "partial", outcomes: "yes" },
      reasons: {
        thinking_depth: "reasoning content encrypted",
        edits_wo_read: "read detection approximate (argument mentions)",
      },
    },
    {
      source: "litellm",
      signals: { reasoning_share: "no", thinking_depth: "no", edits_wo_read: "no", outcomes: "no" },
      reasons: {
        reasoning_share: "logger does not report reasoning yet",
        thinking_depth: "no transcript",
        edits_wo_read: "no transcript",
        outcomes: "no work units",
      },
    },
  ];
}

// -------------------------------------------------------------------
// Per-repo edits-without-read trend (Claude sessions only)
// -------------------------------------------------------------------

export interface RepoEditsTrend {
  repo: string;
  weeks: { week: string; pct: number; n: number }[];
  events: { at: string; ref: string }[];
}

const TREND_MIN_EDITS = 20;
const TREND_MAX_REPOS = 6;

/**
 * Weekly edits-without-read rate per repo, with the repo's rules-promoted
 * markers alongside — the "did the ratchet change behavior" cut.
 *
 * Claude sessions only: the codex approximation barely fires and would read
 * as false health. Sessions map to a repo through usage_events by
 * session_id ONLY — usage_events.source becomes "skeleton-crew" for crew
 * worktree cwds while session_behavior.source stays the harness name, so a
 * (source, session_id) join silently drops every pipeline session.
 */
export function editsTrendByRepo(
  window: DisciplineWindow = "all",
  dbPath?: string,
): RepoEditsTrend[] {
  return withStore((db) => {
    const { clause, binds } = windowClause("sb.last_ts", window);
    const where = andWhere(clause, "sb.source = 'claude'");
    const rows = db
      .prepare(
        `WITH session_repo AS (
           SELECT session_id, lower(project) AS repo, COUNT(*) AS n
           FROM usage_events
           WHERE project IS NOT NULL AND session_id IS NOT NULL
           GROUP BY session_id, lower(project)
         ),
         best AS (
           SELECT session_id, repo FROM (
             SELECT session_id, repo,
                    ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY n DESC, repo) AS rk
             FROM session_repo
           ) WHERE rk = 1
         )
         SELECT b.repo AS repo, substr(sb.last_ts, 1, 10) AS day,
                COALESCE(SUM(sb.edits_total), 0) AS total,
                COALESCE(SUM(sb.edits_wo_read), 0) AS wo
         FROM session_behavior sb
         JOIN best b ON b.session_id = sb.session_id
         ${where} AND sb.last_ts IS NOT NULL
         GROUP BY b.repo, day`,
      )
      .all(...binds) as { repo: string; day: string; total: number; wo: number }[];

    const byRepo = new Map<string, Map<string, { total: number; wo: number }>>();
    for (const r of rows) {
      const week = weekStart(r.day);
      if (week === null) continue;
      const weeks = byRepo.get(r.repo) ?? new Map();
      const acc = weeks.get(week) ?? { total: 0, wo: 0 };
      acc.total += r.total;
      acc.wo += r.wo;
      weeks.set(week, acc);
      byRepo.set(r.repo, weeks);
    }

    const events = db
      .prepare(
        "SELECT repo, ref, at FROM repo_events WHERE kind = 'rules-promoted' ORDER BY at",
      )
      .all() as { repo: string; ref: string; at: string }[];
    const eventsByRepo = new Map<string, { at: string; ref: string }[]>();
    for (const e of events) {
      const list = eventsByRepo.get(e.repo) ?? [];
      list.push({ at: e.at, ref: e.ref });
      eventsByRepo.set(e.repo, list);
    }

    return [...byRepo.entries()]
      .map(([repo, weeks]) => {
        const ordered = [...weeks.entries()].sort((a, b) => a[0].localeCompare(b[0]));
        const totalEdits = ordered.reduce((s, [, v]) => s + v.total, 0);
        return {
          repo,
          totalEdits,
          weeks: ordered.map(([week, v]) => ({
            week,
            pct: (100 * v.wo) / Math.max(v.total, 1),
            n: v.total,
          })),
          events: eventsByRepo.get(repo) ?? [],
        };
      })
      .filter((r) => r.totalEdits >= TREND_MIN_EDITS)
      .sort((a, b) => b.totalEdits - a.totalEdits)
      .slice(0, TREND_MAX_REPOS)
      .map(({ repo, weeks, events: ev }) => ({ repo, weeks, events: ev }));
  }, dbPath);
}

/** Monday of the ISO week containing an ISO date string, or null. */
function weekStart(day: string): string | null {
  const t = Date.parse(day + "T00:00:00Z");
  if (Number.isNaN(t)) return null;
  const d = new Date(t);
  const dow = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - dow);
  return d.toISOString().slice(0, 10);
}
