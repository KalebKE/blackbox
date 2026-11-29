import { qualityByModel, type QualitySources } from "./crew-queries";
import { withStore } from "./store";

/**
 * Per-model discipline telemetry: does a model actually think and research
 * when asked, or guess from memory?
 *
 * Reads the canonical store (usage_events v3 columns + session_behavior)
 * plus qualityByModel (Skeleton Crew workflow runs, read-only) for the
 * outcome anchors. Every signal here is hard telemetry — a fact about the
 * session contract, never a vocabulary proxy.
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

const MIN_EDIT_SAMPLE = 20;

const EFFORTS = ["low", "medium", "high", "xhigh"] as const;

function windowClause(
  col: string,
  window: DisciplineWindow,
): { clause: string; binds: string[] } {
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
    const cols: string[] = hasUnspecified
      ? ["unspecified", ...EFFORTS]
      : [...EFFORTS];

    const byModel = new Map<string, typeof rows>();
    for (const r of rows) {
      const list = byModel.get(r.model) ?? [];
      list.push(r);
      byModel.set(r.model, list);
    }

    const modelRows = [...byModel.entries()]
      .map(([model, cells]) => {
        const byEffort = new Map(
          cells.map((c) => [c.effort ?? "unspecified", c]),
        );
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
export function thinkingPoints(
  window: DisciplineWindow = "all",
  dbPath?: string,
): ThinkingPoint[] {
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
          depth_est:
            redacted && delta > 0 ? Math.round(delta * CHARS_PER_TOKEN) : null,
          n: r.n,
        };
      })
      .sort((a, b) => b.n - a.n);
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
export function editsRows(
  window: DisciplineWindow = "all",
  dbPath?: string,
): EditsRow[] {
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
      .all(...binds) as {
      model: string;
      source: string;
      total: number;
      wo_read: number;
    }[];

    return rows
      .filter((r) => r.total >= MIN_EDIT_SAMPLE)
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

export function outcomeRows(
  windowDays = 14,
  sources: QualitySources = {},
): OutcomeRow[] {
  return qualityByModel(windowDays, sources).map((q) => {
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
        thinking_depth:
          "text redacted in newer harness versions — presence only",
      },
    },
    {
      source: "codex",
      signals: {
        reasoning_share: "yes",
        thinking_depth: "no",
        edits_wo_read: "partial",
        outcomes: "yes",
      },
      reasons: {
        thinking_depth: "reasoning content encrypted",
        edits_wo_read: "read detection approximate (argument mentions)",
      },
    },
    {
      source: "litellm",
      signals: {
        reasoning_share: "no",
        thinking_depth: "no",
        edits_wo_read: "no",
        outcomes: "no",
      },
      reasons: {
        reasoning_share: "logger does not report reasoning yet",
        thinking_depth: "no transcript",
        edits_wo_read: "no transcript",
        outcomes: "no work units",
      },
    },
  ];
}
