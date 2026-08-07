import type Database from "better-sqlite3";
import { withStore } from "./store";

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
      `SELECT t.tag AS tag, e.model AS model, e.ts AS ts,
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
      const seg = new Map<string, number>();
      let segTotal = 0;
      while (i < evs.length && evs[i].ts <= unit.at) {
        seg.set(evs[i].model, (seg.get(evs[i].model) ?? 0) + evs[i].tok);
        segTotal += evs[i].tok;
        i += 1;
      }
      unit.segTokens = segTotal;
      if (segTotal > 0) {
        for (const [model, tok] of seg) unit.shares.set(model, tok / segTotal);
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

export const SIZE_BUCKETS = [
  { key: "XS", sub: "1 SP" },
  { key: "S", sub: "2 SP" },
  { key: "M", sub: "3–4 SP" },
  { key: "L/XL", sub: "5+ SP" },
] as const;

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
 * Rework-free rate per model × bucket. `bySize` buckets by SP (volume),
 * `byType` by conventional-commit task type, `byDispersion` by distinct
 * directories touched (structural complexity — the sharpest predictor of
 * rework on real data). Rows sorted by total n desc.
 */
export function reworkMatrices(
  window: QualityWindow = "all",
  dbPath?: string,
): {
  bySize: RateMatrix;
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

    return {
      bySize: build(SIZE_BUCKETS, (u) => sizeBucket(u.points)),
      byType: build(TYPE_BUCKETS, (u) => typeBucket(u.task_type)),
      byDispersion: build(DISPERSION_BUCKETS, (u) => dispersionBucket(u.dirs)),
      byLanguage: build(LANG_BUCKETS, (u) =>
        LANG_BUCKETS.some((b) => b.key === u.lang) ? u.lang : "other",
      ),
    };
  }, dbPath);
}

export interface DeliveryHealth {
  deliveries: number;
  deliveries_per_day: number;
  /** DORA-style change failure rate: reworked ÷ deliveries. Stricter than
   * DORA's production-incident definition (any same-file fix ≤7d) — track
   * the trend, don't benchmark the absolute. */
  change_failure_rate: number;
  /** Median hours from a delivery to the fix that reworked it (MTTR-ish). */
  median_time_to_fix_hours: number | null;
  /** Cost-of-poor-quality: fix/revert deliveries' share of SP. */
  waste_sp_share: number;
  /** ...and their share of segment tokens (spend proxy). */
  waste_token_share: number;
  cost_per_delivery: number | null;
}

/**
 * DORA-style delivery health over git deliveries (window-scoped).
 *
 * `tag` must match the scope of `fleetCostUsd`: the caller passes a
 * tag-scoped fleet spend, so the delivery count has to be scoped the same way
 * or `cost_per_delivery` divides one repo's dollars by every repo's
 * deliveries. `fleetCostUsd` is REAL spend (local models excluded), while the
 * denominator counts deliveries regardless of which model produced them — the
 * card says so.
 */
export function deliveryHealth(
  window: QualityWindow = "all",
  fleetCostUsd: number | null = null,
  dbPath?: string,
  tag: string | null = null,
): DeliveryHealth {
  return withStore((db) => {
    const all = unitModelShares(db, window);
    const units = tag === null ? all : all.filter((u) => u.project.toLowerCase() === tag);
    const deliveries = units.length;

    const reworked = units.filter((u) => u.rework_ref !== null);
    const waste = units.filter((u) => u.task_type === "fix" || u.task_type === "revert");

    const totalSp = units.reduce((s, u) => s + u.points, 0);
    const wasteSp = waste.reduce((s, u) => s + u.points, 0);
    const totalTok = units.reduce((s, u) => s + u.segTokens, 0);
    const wasteTok = waste.reduce((s, u) => s + u.segTokens, 0);

    // Median delivery → fix interval.
    const fixAt = new Map(units.map((u) => [u.ref, u.at]));
    const hours = reworked
      .map((u) => {
        const fix = u.rework_ref === null ? undefined : fixAt.get(u.rework_ref);
        if (fix === undefined) return null;
        const h = (Date.parse(fix) - Date.parse(u.at)) / 3_600_000;
        return Number.isFinite(h) && h >= 0 ? h : null;
      })
      .filter((h): h is number => h !== null)
      .sort((a, b) => a - b);

    // Days actually COVERED, capped by the window: a 30-day view of a store
    // holding two days of deliveries must not divide by 30 (fleetSummary's
    // effectiveDays makes the same correction — the two cards sit together).
    const spanned = Math.max(
      (Date.parse(units[units.length - 1]?.at ?? "") - Date.parse(units[0]?.at ?? "")) /
        86_400_000,
      1,
    );
    const days = window === "all" ? spanned : Math.min(window, spanned);

    return {
      deliveries,
      deliveries_per_day: deliveries / Math.max(days, 1),
      change_failure_rate: deliveries > 0 ? reworked.length / deliveries : 0,
      median_time_to_fix_hours:
        hours.length > 0 ? hours[Math.floor(hours.length / 2)] : null,
      waste_sp_share: totalSp > 0 ? wasteSp / totalSp : 0,
      waste_token_share: totalTok > 0 ? wasteTok / totalTok : 0,
      cost_per_delivery:
        fleetCostUsd !== null && deliveries > 0 ? fleetCostUsd / deliveries : null,
    };
  }, dbPath);
}
