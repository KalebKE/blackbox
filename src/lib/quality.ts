import type Database from "better-sqlite3";
import { withStore } from "./store";
import { creditWeight } from "./credit";

/**
 * Task complexity × agent performance over ALL work (git-only deliveries).
 *
 * Performance = the REWORK VERIFIER: a delivery is "clean" until a
 * fix/revert commit touches its files within 7 days (stamped by the git
 * scanner). Objective, verifier-class signal — implicit operator feedback
 * recorded by git itself. Complexity = two axes: SIZE (SP buckets) and TASK
 * TYPE (conventional-commit bucket). Each unit's outcome is split across the
 * models in its delivery segment BY TOKEN SHARE (same segmentation as
 * per-model SP in metrics.ts), so `n` is a weight, not a count — a delivery
 * three models worked on contributes a third of itself to each.
 */

export type QualityWindow = number | "all";

export interface UnitShares {
  ref: string;
  project: string;
  points: number;
  at: string;
  task_type: string | null;
  rework_ref: string | null;
  /** Distinct directories touched (structural complexity / dispersion). */
  dirs: number;
  /** Dominant language of the touched files (stack axis). */
  lang: string;
  /** model -> fraction of segment tokens (sums to 1 when usage exists). */
  shares: Map<string, number>;
  /** total tokens in this unit's delivery segment. */
  segTokens: number;
}

function windowClause(col: string, window: QualityWindow): { clause: string; binds: string[] } {
  if (window === "all") return { clause: "", binds: [] };
  const cutoff = new Date(Date.now() - window * 86_400_000).toISOString();
  return { clause: `WHERE ${col} >= ?`, binds: [cutoff] };
}

function joinWhere(clause: string, pred: string): string {
  if (clause === "") return `WHERE ${pred}`;
  return `WHERE ${pred} AND ${clause.slice("WHERE ".length)}`;
}

/**
 * Segment attribution shared with metrics.spByModelAttributed: partition each
 * repo's timeline by its deliveries; each unit's segment is the usage (by
 * repo tag) since the previous delivery, split proportionally by model.
 */
export function unitModelShares(db: Database.Database, window: QualityWindow): UnitShares[] {
  const { clause, binds } = windowClause("delivered_at", window);
  // `points >= 0`, not `> 0`: rework/CFR are SP-independent, and under
  // `points.mode: strict` (every unit 0 SP) a `> 0` filter silently emptied
  // the entire quality layer. Zero-point units contribute 0 to SP splits.
  const units = db
    .prepare(
      `SELECT ref, project, points, delivered_at AS at, task_type, rework_ref,
              diff_stats_json AS diff
       FROM work_units
       ${joinWhere(clause, "project IS NOT NULL AND points >= 0 AND delivered_at IS NOT NULL")}
       ORDER BY delivered_at`,
    )
    .all(...binds) as {
    ref: string;
    project: string;
    points: number;
    at: string;
    task_type: string | null;
    rework_ref: string | null;
    diff: string | null;
  }[];
  if (units.length === 0) return [];

  const byRepo = new Map<string, UnitShares[]>();
  const out: UnitShares[] = [];
  for (const { diff, ...u } of units) {
    const entry: UnitShares = {
      ...u,
      dirs: dirsOf(diff),
      lang: langOf(diff),
      shares: new Map(),
      segTokens: 0,
    };
    out.push(entry);
    const tag = u.project.toLowerCase();
    const list = byRepo.get(tag) ?? [];
    list.push(entry);
    byRepo.set(tag, list);
  }

  // A unit's segment is the usage since the PREVIOUS delivery in its repo.
  // For the first unit inside a window that predecessor sits OUTSIDE it, so
  // the events query needs a per-repo floor: without one, that unit swallowed
  // every event since the beginning of time, taking its dominant model and
  // waste-token share with it. A repo with no earlier delivery keeps an open
  // floor — its first-ever delivery legitimately owns all prior usage.
  const tags = [...byRepo.keys()];
  const prevDelivery = db.prepare(
    `SELECT MAX(delivered_at) AS at FROM work_units
     WHERE LOWER(project) = ? AND delivered_at IS NOT NULL AND delivered_at < ?`,
  );
  const perTag = tags.map((tag) => {
    const first = byRepo.get(tag)![0].at;
    const last = byRepo.get(tag)!.at(-1)!.at;
    const prev = (prevDelivery.get(tag, first) as { at: string | null }).at;
    return { tag, prev, last };
  });
  const events = db
    .prepare(
      `SELECT t.tag AS tag, e.model AS model, e.ts AS ts, e.cwd AS cwd,
              (COALESCE(e.input_tokens,0) + COALESCE(e.output_tokens,0) +
               COALESCE(e.cache_read_tokens,0) + COALESCE(e.cache_write_tokens,0) +
               COALESCE(e.reasoning_tokens,0)) AS tok
       FROM usage_events e JOIN usage_event_tags t ON t.event_id = e.id
       WHERE e.model IS NOT NULL AND e.ts IS NOT NULL AND (
         ${perTag.map(() => "(t.tag = ? AND (? IS NULL OR e.ts > ?) AND e.ts <= ?)").join(" OR ")})
       ORDER BY t.tag, e.ts`,
    )
    .all(...perTag.flatMap((p) => [p.tag, p.prev, p.prev, p.last])) as {
    tag: string;
    model: string;
    ts: string;
    cwd: string | null;
    tok: number;
  }[];

  const eventsByTag = new Map<string, typeof events>();
  for (const e of events) {
    const list = eventsByTag.get(e.tag) ?? [];
    list.push(e);
    eventsByTag.set(e.tag, list);
  }

  for (const [tag, unitList] of byRepo) {
    const evs = eventsByTag.get(tag) ?? [];
    let i = 0;
    for (const unit of unitList) {
      // Credit follows the WORK: each event's tokens are scaled by its
      // role's credit weight (implementing 1.0, planning/review reduced —
      // src/lib/credit.ts) before shares are computed. Dollars elsewhere
      // stay raw; this only decides who a delivery is credited to.
      const seg = new Map<string, number>();
      const raw = new Map<string, number>();
      let segTotal = 0;
      let weightedTotal = 0;
      while (i < evs.length && evs[i].ts <= unit.at) {
        const w = creditWeight(evs[i].cwd);
        seg.set(evs[i].model, (seg.get(evs[i].model) ?? 0) + evs[i].tok * w);
        raw.set(evs[i].model, (raw.get(evs[i].model) ?? 0) + evs[i].tok);
        segTotal += evs[i].tok;
        weightedTotal += evs[i].tok * w;
        i += 1;
      }
      // segTokens stays RAW volume — it answers "how big was this segment",
      // not "who earned it".
      unit.segTokens = segTotal;
      if (weightedTotal > 0) {
        for (const [model, tok] of seg) unit.shares.set(model, tok / weightedTotal);
      } else if (segTotal > 0) {
        // Every event down-weighted to zero (e.g. an all-planning segment
        // under credit.planning: 0). Unweighted shares are truer than none.
        for (const [model, tok] of raw) unit.shares.set(model, tok / segTotal);
      }
    }
  }
  return out;
}

// Structural complexity: distinct directories among the touched files.
function dirsOf(diffJson: string | null): number {
  if (diffJson === null) return 0;
  try {
    const files = (JSON.parse(diffJson) as { files?: string[] }).files ?? [];
    return new Set(
      files.map((f) => (f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : ".")),
    ).size;
  } catch {
    return 0;
  }
}

const EXT_LANG: Record<string, string> = {
  ts: "typescript",
  tsx: "typescript",
  js: "typescript",
  mjs: "typescript",
  kt: "kotlin",
  kts: "kotlin",
  swift: "swift",
  ex: "elixir",
  exs: "elixir",
  heex: "elixir",
  py: "python",
  md: "docs/config",
  yaml: "docs/config",
  yml: "docs/config",
  json: "docs/config",
  toml: "docs/config",
};

// Stack axis: the dominant language among the touched files (by file count).
function langOf(diffJson: string | null): string {
  if (diffJson === null) return "other";
  let files: string[] = [];
  try {
    files = (JSON.parse(diffJson) as { files?: string[] }).files ?? [];
  } catch {
    return "other";
  }
  const counts = new Map<string, number>();
  for (const f of files) {
    const ext = f.includes(".") ? f.slice(f.lastIndexOf(".") + 1).toLowerCase() : "";
    const lang = EXT_LANG[ext] ?? "other";
    counts.set(lang, (counts.get(lang) ?? 0) + 1);
  }
  let best = "other";
  let bn = 0;
  for (const [lang, n] of counts) {
    if (n > bn) {
      best = lang;
      bn = n;
    }
  }
  return best;
}

export const DISPERSION_BUCKETS = [
  { key: "Focused", sub: "1 dir" },
  { key: "Local", sub: "2–3 dirs" },
  { key: "Spread", sub: "4–7 dirs" },
  { key: "Cross-cutting", sub: "8+ dirs" },
] as const;

export const LANG_BUCKETS = [
  { key: "typescript", sub: "" },
  { key: "kotlin", sub: "" },
  { key: "swift", sub: "" },
  { key: "elixir", sub: "" },
  { key: "python", sub: "" },
  { key: "docs/config", sub: "" },
  { key: "other", sub: "" },
] as const;

export const TYPE_BUCKETS = [
  { key: "feat", sub: "" },
  { key: "fix", sub: "" },
  { key: "refactor", sub: "" },
  { key: "test", sub: "" },
  { key: "docs", sub: "" },
  { key: "chore", sub: "" },
  { key: "other", sub: "" },
] as const;

function sizeBucket(points: number): string {
  if (points <= 1) return "XS";
  if (points <= 2) return "S";
  if (points <= 4) return "M";
  return "L/XL";
}

export function dispersionBucket(dirs: number): string {
  if (dirs <= 1) return "Focused"; // incl. 0 (no file list)
  if (dirs <= 3) return "Local";
  if (dirs <= 7) return "Spread";
  return "Cross-cutting";
}

function typeBucket(taskType: string | null): string {
  const known = new Set(["feat", "fix", "refactor", "test", "docs", "chore"]);
  if (taskType && known.has(taskType)) return taskType;
  return "other"; // incl. perf/revert/null — small populations fold here
}

export interface RateCell {
  rate: number;
  n: number;
  reliable: boolean;
}

export interface RateMatrix {
  cols: { key: string; sub: string }[];
  rows: { model: string; cells: Record<string, RateCell> }[];
}

export const MIN_RELIABLE_N = 5;

/**
 * Rework-free rate per model × bucket. `byType` buckets by
 * conventional-commit task type, `byDispersion` by distinct
 * directories touched (structural complexity — the sharpest predictor of
 * rework on real data). Rows sorted by total n desc.
 */
export function reworkMatrices(
  window: QualityWindow = "all",
  dbPath?: string,
): {
  byType: RateMatrix;
  byDispersion: RateMatrix;
  byLanguage: RateMatrix;
} {
  return withStore((db) => {
    const units = unitModelShares(db, window);

    const build = (
      cols: readonly { key: string; sub: string }[],
      bucketOf: (u: UnitShares) => string,
    ): RateMatrix => {
      // SHARE-WEIGHTED, not winner-take-all. A unit whose segment split
      // 40/30/30 across models used to credit the plurality model with the
      // whole outcome and the other two with nothing — so a model doing a
      // third of the work carried none of the blame for a rework, and the
      // 40% model carried all of it. Each model now carries exactly its
      // share, and the shares still sum to one delivery.
      const byModel = new Map<string, Map<string, { clean: number; n: number }>>();
      for (const u of units) {
        const bucket = bucketOf(u);
        for (const [model, share] of u.shares) {
          if (share <= 0) continue;
          const buckets = byModel.get(model) ?? new Map();
          const cell = buckets.get(bucket) ?? { clean: 0, n: 0 };
          cell.n += share;
          if (u.rework_ref === null) cell.clean += share;
          buckets.set(bucket, cell);
          byModel.set(model, buckets);
        }
      }

      const rows = [...byModel.entries()]
        .map(([model, buckets]) => {
          const cells: Record<string, RateCell> = {};
          let total = 0;
          for (const c of cols) {
            const cell = buckets.get(c.key);
            const n = cell?.n ?? 0;
            total += n;
            cells[c.key] = {
              rate: n > 0 ? (cell!.clean / n) : 0,
              n,
              reliable: n >= MIN_RELIABLE_N,
            };
          }
          return { model, cells, total };
        })
        .sort((a, b) => b.total - a.total)
        .map(({ model, cells }) => ({ model, cells }));

      return { cols: [...cols], rows };
    };

    // No bySize: it bucketed by story points — diff-size, the estimator's
    // own output — so the matrix ranked models by the metric under test.
    return {
      byType: build(TYPE_BUCKETS, (u) => typeBucket(u.task_type)),
      byDispersion: build(DISPERSION_BUCKETS, (u) => dispersionBucket(u.dirs)),
      byLanguage: build(LANG_BUCKETS, (u) =>
        LANG_BUCKETS.some((b) => b.key === u.lang) ? u.lang : "other",
      ),
    };
  }, dbPath);
}

/**
 * Spearman rank correlation with average ranks for ties. Null when fewer
 * than 5 pairs — a rank correlation on 3 points is a coin with extra steps.
 *
 * Used to test the dashboard's own calibration rule: a process signal
 * (edits-without-prior-read) may only claim a direction ("lower is better")
 * if it actually correlates with the outcome measure (clean rate). Checked
 * live 2026-08-07: rho = +0.54 across 7 models — the WRONG sign for the
 * claim and not significant at that n, so the page states the null result
 * instead of the direction.
 */
export function spearman(pairs: { x: number; y: number }[]): number | null {
  const n = pairs.length;
  if (n < 5) return null;
  const rank = (vals: number[]): number[] => {
    const idx = vals.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
    const ranks = new Array<number>(n);
    let k = 0;
    while (k < n) {
      let j = k;
      while (j + 1 < n && idx[j + 1].v === idx[k].v) j++;
      const avg = (k + j) / 2 + 1;
      for (let m = k; m <= j; m++) ranks[idx[m].i] = avg;
      k = j + 1;
    }
    return ranks;
  };
  const rx = rank(pairs.map((p) => p.x));
  const ry = rank(pairs.map((p) => p.y));
  const mean = (n + 1) / 2;
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < n; i++) {
    num += (rx[i] - mean) * (ry[i] - mean);
    dx += (rx[i] - mean) ** 2;
    dy += (ry[i] - mean) ** 2;
  }
  if (dx === 0 || dy === 0) return null;
  return Math.round((num / Math.sqrt(dx * dy)) * 100) / 100;
}
