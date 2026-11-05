import type Database from "better-sqlite3";
import { creditWeight } from "./credit";

/**
 * Role-weighted model shares for the CLI's compatibility diff-size metrics.
 * Each git delivery receives the usage since its repository's prior delivery.
 * These token shares are separate from assessed PR work units on the dashboard.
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

function windowClause(
  col: string,
  window: QualityWindow,
): { clause: string; binds: string[] } {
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
export function unitModelShares(
  db: Database.Database,
  window: QualityWindow,
): UnitShares[] {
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
        for (const [model, tok] of seg)
          unit.shares.set(model, tok / weightedTotal);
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
      files.map((f) =>
        f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : ".",
      ),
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
    const ext = f.includes(".")
      ? f.slice(f.lastIndexOf(".") + 1).toLowerCase()
      : "";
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
