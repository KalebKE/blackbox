import { withStore } from "./store";
import { implCoverage, qualityByModel } from "./crew-queries";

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
      // No plain turns → no baseline to difference against. Coercing the NULL
      // to 0 made `delta` the model's FULL average output, pinning
      // always-thinking models at a fabricated 100% and sorting them to the
      // top of the chart. An unmeasurable share is omitted, not invented.
      if (c.plain_out === null || c.think_out === null) continue;
      const delta = Math.max(c.think_out - c.plain_out, 0);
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
 * session_behavior (sessions that STARTED in the window).
 *
 * Groups below the edit floor are dropped rather than plotted: with
 * `Math.max(total, 1)` a model that edited nothing rendered a flawless 0%,
 * identical to one that read before all 6,000 of its edits. `n` rides along
 * so the chart can show it — a 12.5% from n=8 is not a 12.5% from n=4,693.
 */
export function editsRows(window: DisciplineWindow = "all", dbPath?: string): EditsRow[] {
  return withStore((db) => {
    const { clause, binds } = windowClause("session_at", window);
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
      .filter((r) => r.total >= TREND_MIN_WEEK_EDITS)
      .map((r) => ({
        model: r.model,
        source: r.source,
        pct: (100 * r.wo_read) / r.total,
        n: r.total,
      }))
      .sort((a, b) => b.n - a.n);
  }, dbPath);
}

export interface OutcomeRow {
  model: string;
  review_pass_rate: number | null;
  ci_pass_rate: number | null;
  /** Failed gates ÷ gates run, 0..1 — a RATE, so it sits on the same axis as
   *  the two pass rates beside it. */
  rework_rate: number | null;
  /** Gates observed, for the low-sample caveat. */
  n: number;
}

/**
 * Review/CI pass rates + rework per model (crew runs only) — the calibration
 * target: process signals earn their place only by correlating with these.
 *
 * rework is a RATE, not a count: an unnormalized "23 failures" plotted beside
 * two percentages made the highest-volume model look like the worst one at
 * identical quality.
 */
/**
 * How much of the crew window the outcome anchors actually speak for.
 * `node_executions.model` is unpopulated for a large minority of rows, so the
 * panel states its coverage rather than letting a shrinking denominator read
 * as a complete picture.
 */
export function outcomeCoverage(
  windowDays = 14,
  eventsDbPath?: string,
): { attributed: number; total: number } {
  return implCoverage(windowDays, eventsDbPath);
}

export function outcomeRows(windowDays = 14, eventsDbPath?: string): OutcomeRow[] {
  return qualityByModel(windowDays, eventsDbPath).map((q) => {
    const gates = q.review_pass + q.review_fail + q.ci_pass + q.ci_fail;
    return {
      model: q.model,
      review_pass_rate: q.review_pass_rate,
      ci_pass_rate: q.ci_pass_rate,
      rework_rate: gates > 0 ? (q.review_fail + q.ci_fail) / gates : null,
      n: gates,
    };
  });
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

/**
 * There is deliberately no lifetime-total floor. The per-week floor below
 * runs first, so any surviving week is already measured; a lifetime floor on
 * top of it could only ever drop a series that had exactly one good week —
 * and that is real data (often a newly-introduced model), drawn honestly as a
 * lone dot rather than a line by contiguousRuns.
 */
/**
 * Per-POINT floor: one edit plots as a hard 0% or 100% and, drawn beside an
 * n=4693 week, reads as a dramatic swing in discipline. A week below this is
 * not measured, so it is not plotted.
 */
const TREND_MIN_WEEK_EDITS = 20;
const TREND_MAX_REPOS = 6;

/**
 * Tags that describe HOW a session ran, not WHICH repo it touched. Crew
 * sessions carry both (["skeleton-crew", "billfold-backend"]); keying on the
 * mode tag would pile every pipeline session into one phantom repo.
 *
 * "skeleton-crew" is deliberately absent: it is a real repo as well as the
 * pipeline marker, so it is only used when no other repo tag is present.
 */
const MODE_TAGS = new Set([
  "interactive",
  "oversight",
  "claude",
  "codex",
  "litellm",
  "lmstudio",
  "push",
]);

/**
 * Series name for sessions that resolve to NO repo — an `oversight` or
 * bare-`interactive` session, or one run outside any tracked repo. Dropping
 * them silently made the by-repo chart look like full coverage while an
 * unstated share of the fleet's edits went unplotted; as its own line it
 * discloses how much the cut can't attribute.
 */
const UNATTRIBUTED = "'(no repo)'";

/** Day bucket in LOCAL time — see metrics.dayExpr for why. */
function localDayExpr(col: string): string {
  return `substr(datetime(${col}, 'localtime'), 1, 10)`;
}

/**
 * Weekly edits-without-read rate per repo, with the repo's rules-promoted
 * markers alongside — the "did the ratchet change behavior" cut.
 *
 * Claude sessions only: the codex approximation barely fires and would read
 * as false health. Sessions map to a repo through usage_events by
 * session_id ONLY — usage_events.source becomes "skeleton-crew" for crew
 * worktree cwds while session_behavior.source stays the harness name, so a
 * (source, session_id) join silently drops every pipeline session.
 *
 * Repos are keyed by CANONICAL TAG (usage_event_tags), not by
 * `lower(project)`. `project` is a directory basename and is not a repo
 * identifier: it merges distinct repos that share one (~/StudioProjects/OBD2
 * and ~/xCodeProjects/OBD2 both → "obd2"), mints phantom repos from worktree
 * names (".claude/worktrees/perf-followup"), and never matches
 * repo_events.repo — which is why promotion markers silently vanished for
 * every repo whose directory name differs from its slug. The tagger already
 * resolved the real repo at ingest; use its answer.
 */
export function editsTrendByRepo(
  window: DisciplineWindow = "all",
  dbPath?: string,
): RepoEditsTrend[] {
  return withStore((db) => {
    const { clause, binds } = windowClause("sb.session_at", window);
    const where = andWhere(clause, "sb.source = 'claude'");
    const rows = db
      .prepare(
        `WITH session_repo AS (
           SELECT e.session_id, t.tag AS repo, COUNT(*) AS n,
                  (t.tag = 'skeleton-crew') AS is_mode
           FROM usage_events e
           JOIN usage_event_tags t ON t.event_id = e.id
           WHERE e.session_id IS NOT NULL
             AND t.tag NOT IN (${[...MODE_TAGS].map((m) => `'${m}'`).join(", ")})
           GROUP BY e.session_id, t.tag
         ),
         best AS (
           SELECT session_id, repo FROM (
             SELECT session_id, repo,
                    ROW_NUMBER() OVER (
                      PARTITION BY session_id ORDER BY is_mode ASC, n DESC, repo
                    ) AS rk
             FROM session_repo
           ) WHERE rk = 1
         )
         SELECT COALESCE(b.repo, ${UNATTRIBUTED}) AS repo,
                ${localDayExpr("sb.session_at")} AS day,
                COALESCE(SUM(sb.edits_total), 0) AS total,
                COALESCE(SUM(sb.edits_wo_read), 0) AS wo
         FROM session_behavior sb
         LEFT JOIN best b ON b.session_id = sb.session_id
         ${where} AND sb.session_at IS NOT NULL
         GROUP BY 1, day`,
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
        // Drop unmeasured weeks BEFORE anything else. A week with no edits
        // has no rate; the old `wo / max(total, 1)` rendered it as 0%, so
        // "Claude edited nothing here" was drawn identically to "Claude read
        // before every single edit" — the most flattering possible reading of
        // missing data.
        const ordered = [...weeks.entries()]
          .filter(([, v]) => v.total >= TREND_MIN_WEEK_EDITS)
          .sort((a, b) => a[0].localeCompare(b[0]));
        const totalEdits = ordered.reduce((s, [, v]) => s + v.total, 0);
        return {
          repo,
          totalEdits,
          weeks: ordered.map(([week, v]) => ({
            week,
            pct: (100 * v.wo) / v.total,
            n: v.total,
          })),
          events: eventsByRepo.get(repo) ?? [],
        };
      })
      .sort((a, b) => b.totalEdits - a.totalEdits)
      .slice(0, TREND_MAX_REPOS)
      .map(({ repo, weeks, events: ev }) => ({ repo, weeks, events: ev }));
  }, dbPath);
}

export interface ModelEditsTrend {
  model: string;
  weeks: { week: string; pct: number; n: number }[];
  events: { at: string; ref: string }[];
}

/**
 * Weekly edits-without-read rate PER MODEL — the ratchet cut that can
 * actually be read as behavior.
 *
 * The by-repo cut cannot: model is a first-order driver of this metric
 * (opus-4-8 32%, opus-5 46%, fable-5 48%, sonnet-4-6 61% lifetime), and the
 * roster churned mid-series. A repo line rising from 14% to 61% is mostly
 * describing which model did the editing that week. Holding model constant
 * removes that: each line is one model, so a rise within a line is the model
 * behaving differently, not the mix moving underneath it.
 *
 * Caveat this view does NOT fix: week-to-week variance within a single model
 * is large (opus-4-8 ranges 21.6%–46.3% with no direction), wider than the
 * gap between models. Read these lines as bands, not as trends, until a line
 * moves further than its own historical swing.
 *
 * Rules-promotion markers are deduped to one per DAY: every repo was promoted
 * in a single sweep, and this view is fleet-wide, so the per-repo refs would
 * stack eight identical lines on the same pixel.
 */
export function editsTrendByModel(
  window: DisciplineWindow = "all",
  dbPath?: string,
): ModelEditsTrend[] {
  return withStore((db) => {
    const { clause, binds } = windowClause("session_at", window);
    const where = andWhere(clause, "source = 'claude'");
    const rows = db
      .prepare(
        `SELECT model, ${localDayExpr("session_at")} AS day,
                COALESCE(SUM(edits_total), 0) AS total,
                COALESCE(SUM(edits_wo_read), 0) AS wo
         FROM session_behavior
         ${where} AND session_at IS NOT NULL AND model IS NOT NULL
         GROUP BY model, day`,
      )
      .all(...binds) as { model: string; day: string; total: number; wo: number }[];

    const byModel = new Map<string, Map<string, { total: number; wo: number }>>();
    for (const r of rows) {
      const week = weekStart(r.day);
      if (week === null) continue;
      const weeks = byModel.get(r.model) ?? new Map();
      const acc = weeks.get(week) ?? { total: 0, wo: 0 };
      acc.total += r.total;
      acc.wo += r.wo;
      weeks.set(week, acc);
      byModel.set(r.model, weeks);
    }

    const promoted = db
      .prepare(
        "SELECT ref, at FROM repo_events WHERE kind = 'rules-promoted' ORDER BY at",
      )
      .all() as { ref: string; at: string }[];
    const byDay = new Map<string, { at: string; ref: string }>();
    for (const e of promoted) {
      const day = e.at.slice(0, 10);
      if (!byDay.has(day)) byDay.set(day, { at: e.at, ref: e.ref });
    }
    const events = [...byDay.values()];

    return [...byModel.entries()]
      .map(([model, weeks]) => {
        const ordered = [...weeks.entries()]
          .filter(([, v]) => v.total >= TREND_MIN_WEEK_EDITS)
          .sort((a, b) => a[0].localeCompare(b[0]));
        const totalEdits = ordered.reduce((s, [, v]) => s + v.total, 0);
        return {
          model,
          totalEdits,
          weeks: ordered.map(([week, v]) => ({ week, pct: (100 * v.wo) / v.total, n: v.total })),
          events,
        };
      })
      .sort((a, b) => b.totalEdits - a.totalEdits)
      .slice(0, TREND_MAX_REPOS)
      .map(({ model, weeks, events: ev }) => ({ model, weeks, events: ev }));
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

export interface CreationShareWeek {
  week: string;
  /** New files created ÷ (creations + edits), 0..100. */
  pct: number;
  n: number;
}

/**
 * Weekly share of file-touches that CREATED a file rather than edited one.
 *
 * This is the companion the ratchet chart needs to be read honestly. Creations
 * were previously counted as edits-without-read — they can't be anything else,
 * since nothing existed to read — which meant a scaffolding-heavy week and a
 * careless week produced the same number. Now that they are separated, this
 * line says which kind of week it was: the ratchet dropping while this rises
 * is a change of activity, not of discipline.
 */
export function creationShare(
  window: DisciplineWindow = "all",
  dbPath?: string,
): CreationShareWeek[] {
  return withStore((db) => {
    const { clause, binds } = windowClause("session_at", window);
    const rows = db
      .prepare(
        `SELECT ${localDayExpr("session_at")} AS day,
                COALESCE(SUM(edits_total), 0) AS edits,
                COALESCE(SUM(writes_new), 0) AS created
         FROM session_behavior
         ${andWhere(clause, "source = 'claude' AND session_at IS NOT NULL")}
         GROUP BY day`,
      )
      .all(...binds) as { day: string; edits: number; created: number }[];

    const weeks = new Map<string, { edits: number; created: number }>();
    for (const r of rows) {
      const week = weekStart(r.day);
      if (week === null) continue;
      const acc = weeks.get(week) ?? { edits: 0, created: 0 };
      acc.edits += r.edits;
      acc.created += r.created;
      weeks.set(week, acc);
    }

    return [...weeks.entries()]
      .filter(([, v]) => v.edits + v.created >= TREND_MIN_WEEK_EDITS)
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([week, v]) => ({
        week,
        pct: (100 * v.created) / (v.created + v.edits),
        n: v.created + v.edits,
      }));
  }, dbPath);
}
