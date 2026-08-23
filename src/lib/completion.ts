import type Database from "better-sqlite3";
import { allModelRates, rateEpochs, withStore, type RateBook } from "./store";
import { costFromRates, matchAt } from "./rates";
import { localAgents } from "./config";
import {
  DISPERSION_BUCKETS,
  dispersionBucket,
  unitModelShares,
  type QualityWindow,
  type UnitShares,
} from "./quality";
import { windowCutoffIso } from "./metrics";
import { creditWeight } from "./credit";

/**
 * Cost of OUTPUT — what a completed piece of work costs, failures included.
 *
 * The headline this replaces was cost per story point, and story points here
 * are diff-size buckets: it measured dollars per unit of diff, so a week of
 * large mechanical renames looked efficient and a week of subtle fixes looked
 * expensive. This module divides by something that had to survive contact
 * with reality instead.
 *
 * COMPLETION = a git delivery. SUCCESS = the rework verifier left it alone
 * (no fix/revert touched its files within 7 days). Both are repo facts
 * blackbox derives itself from git history — no model opinion, no
 * self-report, and no dependency on the pipeline that produced the work, so
 * these numbers can be COMPARED against skeleton-crew's own rather than
 * being a restatement of them.
 *
 * Two properties make the numbers honest that the old ones were not:
 *
 *  - **Failure-inclusive by construction.** The numerator is every dollar in
 *    the window; the denominator is only work that held up. Spend on
 *    abandoned attempts, dead ends and review churn is already inside each
 *    delivery's segment (see `unitModelShares`), so it cannot be averaged
 *    away — which is the failure mode cost-per-task benchmarks exist to
 *    avoid.
 *  - **Right-censoring is respected.** A delivery younger than the verifier
 *    window has not had its chance to be reworked. Counting it as clean
 *    inflates recent weeks toward 100%; it is reported as PENDING and left
 *    out of the rate entirely.
 */

/** The rework verifier's observation window (matches git.ts REWORK_WINDOW). */
export const REWORK_WINDOW_DAYS = 7;

export interface CostOfOutput {
  /** Real spend in the window (local shadow dollars excluded). */
  spend_usd: number;
  deliveries: number;
  /** Deliveries old enough for the verifier to have spoken. */
  settled: number;
  clean: number;
  reworked: number;
  /** Too young to judge — excluded from the rate, not assumed clean. */
  pending: number;
  /** clean ÷ settled, or null when nothing has settled. */
  clean_rate: number | null;
  /** Window spend ÷ clean deliveries — the headline. Null with no clean work. */
  cost_per_clean: number | null;
  /** Spend inside fix/revert delivery segments. */
  waste_usd: number;
  /** Spend after each repo's last delivery — paid for, not yet shipped. */
  open_tail_usd: number;
  /** The remainder: spend that reached a non-waste delivery. */
  shipped_usd: number;
  /** (original + fix-chain cost) ÷ original, over reworked deliveries. */
  rework_multiplier: number | null;
  /** TRUE median hours from a delivery to the fix that reworked it —
   *  average of the middle pair on even n (the old card reported the upper
   *  middle), settled pairs only. */
  median_fix_hours: number | null;
  /** Deliveries ÷ days actually covered by deliveries in the window. */
  deliveries_per_day: number | null;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

interface Priced {
  unit: UnitShares;
  usd: number;
  /** arm key -> { usd, tok, wtok } within this unit's segment. `wtok` is
   *  tokens scaled by the role's credit weight (src/lib/credit.ts) — the
   *  basis for delivery CREDIT. `tok` stays raw; `usd` stays real money. */
  arms: Map<string, { usd: number; tok: number; wtok: number }>;
}

/**
 * An ARM is the thing you actually choose: a model AND the effort you asked
 * it for. Rolling effort up into the model hides the only lever that is free
 * to pull. Effort is recorded per turn for codex; claude turns carry none, so
 * they read "—" rather than being dropped.
 */
export function armKey(model: string | null, effort: string | null): string {
  return `${model ?? "(unknown)"} / ${effort ?? "—"}`;
}

/**
 * Price each unit's segment by re-walking the same events `unitModelShares`
 * walked, but keeping token BUCKETS per model instead of shares — cost needs
 * per-bucket rates, and a share has already thrown that away.
 */
/**
 * Shared base for the four cost aggregates. `unitModelShares` (~2.8s at window=all) and
 * `pricedSegments` (~9s) were each computed FOUR times per page — once inside
 * armPerformance, costTrend, costOfOutput and costCurve — with identical arguments, for
 * ~35s of the page's 82s spent recomputing the same numbers.
 *
 * Cached per (window, tag) against the connection object, so the entry lives exactly as
 * long as the surrounding `withStoreSnapshot` does: within a snapshot the four callers
 * share one connection and one deferred read transaction, so a base computed once is by
 * construction the consistent view that snapshot exists to guarantee. A later snapshot
 * opens a new connection and the WeakMap drops the old entry with it.
 */
const costBaseCache = new WeakMap<
  Database.Database,
  Map<string, { units: UnitShares[]; priced: Priced[]; tailUsd: number; totalUsd: number }>
>();

function costBase(
  db: Database.Database,
  window: QualityWindow,
  tag: string | null,
): { units: UnitShares[]; priced: Priced[]; tailUsd: number; totalUsd: number } {
  let perDb = costBaseCache.get(db);
  if (perDb === undefined) {
    perDb = new Map();
    costBaseCache.set(db, perDb);
  }
  const key = `${window}\u001f${tag ?? ""}`;
  const hit = perDb.get(key);
  if (hit !== undefined) return hit;

  const rates = allModelRates(db);
  const epochs = rateEpochs(rates);
  const all = unitModelShares(db, window);
  const units = tag === null ? all : all.filter((u) => u.project.toLowerCase() === tag);
  const { priced, tailUsd, totalUsd } = pricedSegments(db, units, window, tag, rates, epochs);

  const base = { units, priced, tailUsd, totalUsd };
  perDb.set(key, base);
  return base;
}

function pricedSegments(
  db: Database.Database,
  units: UnitShares[],
  window: QualityWindow,
  tag: string | null,
  rates: RateBook,
  epochs: string[],
): { priced: Priced[]; tailUsd: number; totalUsd: number } {
  const local = localAgents();
  // ONE TAG PER EVENT. usage_event_tags fans out — a crew session carries
  // both `skeleton-crew` and its repo tag — so joining it naively counts the
  // same dollar under every tag it wears. That is fine for the per-tag
  // comparison tables (documented, captioned "don't sum this column") and
  // fatal here, where the total must reconcile with fleet spend.
  //
  // Preference order: a delivering repo tag, with `skeleton-crew` LAST among
  // those. skeleton-crew is both a real repo and the pipeline mode marker
  // (the same duality discipline.ts documents), so pipeline events carry
  // [skeleton-crew, <repo>] — and a plain alphabetical tie-break let the
  // marker steal every repo sorting after "s". Measured live: 55.8% of
  // repo-tagged events carry the pair, and tracklite/tracqi-ios segments
  // were attributing to skeleton-crew wholesale.
  const repoTags = new Set(units.map((u) => u.project.toLowerCase()));
  const cutoff = windowCutoffIso(window);
  const binds: unknown[] = [];
  const preds: string[] = ["e.ts IS NOT NULL"];
  if (cutoff !== null) {
    preds.push("e.ts >= ?");
    binds.push(cutoff);
  }
  if (tag !== null) {
    preds.push(`e.id IN (SELECT event_id FROM usage_event_tags WHERE tag = ?)`);
    binds.push(tag);
  }
  const rows = db
    .prepare(
      `SELECT e.id AS id,
              (SELECT t.tag FROM usage_event_tags t
                WHERE t.event_id = e.id
                ORDER BY (t.tag IN (${[...repoTags].map(() => "?").join(",") || "''"})) DESC,
                         (t.tag != 'skeleton-crew') DESC,
                         t.tag
                LIMIT 1) AS tag,
              e.model AS model, e.ts AS ts, e.agent AS agent,
              COALESCE(e.input_tokens,0) i, COALESCE(e.output_tokens,0) o,
              COALESCE(e.cache_read_tokens,0) cr, COALESCE(e.cache_write_tokens,0) cw,
              COALESCE(e.cache_write_1h_tokens,0) cw1, COALESCE(e.reasoning_tokens,0) r,
              e.requested_effort AS effort, e.cost_usd_reported AS reported,
              e.cwd AS cwd
       FROM usage_events e
       WHERE ${preds.join(" AND ")}
       ORDER BY tag, e.ts`,
    )
    .all(...[...repoTags], ...binds) as {
    id: number;
    tag: string | null;
    model: string | null;
    ts: string;
    agent: string | null;
    i: number;
    o: number;
    cr: number;
    cw: number;
    cw1: number;
    r: number;
    effort: string | null;
    reported: number | null;
    cwd: string | null;
  }[];

  const priceOf = (row: (typeof rows)[number]): number => {
    if (local.includes(row.agent ?? "")) return 0; // shadow dollars are not spend
    // Trust a reported cost only when it is POSITIVE. litellm reports 0.0
    // (not NULL) for models absent from ITS price DB — that is "unknown",
    // not "free"; those rows get priced from our rates like NULL ones.
    if (row.reported !== null && row.reported > 0) return row.reported;
    const epoch = epochs.filter((d) => d <= row.ts).at(-1) ?? epochs[0] ?? "1970-01-01";
    return costFromRates(matchAt(rates, row.model ?? "", epoch), {
      input_tokens: row.i,
      output_tokens: row.o,
      cache_read_tokens: row.cr,
      cache_write_tokens: row.cw,
      cache_write_1h_tokens: row.cw1,
      reasoning_tokens: row.r,
    });
  };

  const byTag = new Map<string, typeof rows>();
  for (const row of rows) {
    // An untagged event still spent money; it just has no repo to ship to.
    const key = row.tag ?? "";
    const list = byTag.get(key) ?? [];
    list.push(row);
    byTag.set(key, list);
  }

  const unitsByTag = new Map<string, UnitShares[]>();
  for (const u of units) {
    const k = u.project.toLowerCase();
    const list = unitsByTag.get(k) ?? [];
    list.push(u);
    unitsByTag.set(k, list);
  }

  const priced: Priced[] = [];
  let tailUsd = 0;
  let totalUsd = 0;

  for (const [t, evs] of byTag) {
    const list = unitsByTag.get(t) ?? [];
    let i = 0;
    for (const unit of list) {
      let usd = 0;
      const arms = new Map<string, { usd: number; tok: number; wtok: number }>();
      while (i < evs.length && evs[i].ts <= unit.at) {
        const row = evs[i];
        const cost = priceOf(row);
        usd += cost;
        const key = armKey(row.model, row.effort);
        const acc = arms.get(key) ?? { usd: 0, tok: 0, wtok: 0 };
        const tok = row.i + row.o + row.cr + row.cw + row.r;
        acc.usd += cost;
        acc.tok += tok;
        acc.wtok += tok * creditWeight(row.cwd);
        arms.set(key, acc);
        i += 1;
      }
      priced.push({ unit, usd, arms });
      totalUsd += usd;
    }
    // Everything past this repo's last delivery is the OPEN TAIL: money spent
    // on work that has not shipped. It has no segment to fold into, which is
    // exactly why it was invisible before.
    while (i < evs.length) {
      const usd = priceOf(evs[i]);
      tailUsd += usd;
      totalUsd += usd;
      i += 1;
    }
  }
  return { priced, tailUsd, totalUsd };
}

const WASTE_TYPES = new Set(["fix", "revert"]);

/** Cost of output for a window, optionally scoped to a repo tag. */
export function costOfOutput(
  window: QualityWindow = "all",
  tag: string | null = null,
  dbPath?: string,
): CostOfOutput {
  return withStore((db) => {
    const { units, priced, tailUsd, totalUsd } = costBase(db, window, tag);

    const cutoff = Date.now() - REWORK_WINDOW_DAYS * 86_400_000;
    let clean = 0;
    let reworked = 0;
    let pending = 0;
    let wasteUsd = 0;
    const byRef = new Map<string, Priced>();

    for (const p of priced) {
      byRef.set(p.unit.ref, p);
      if (WASTE_TYPES.has(p.unit.task_type ?? "")) wasteUsd += p.usd;

      // Eligibility depends on AGE ALONE, never on the outcome. Letting a
      // young REWORKED delivery settle while its young CLEAN sibling stays
      // pending selects for failure: only the fast failures are old enough to
      // count. Measured on the live store, that read a 7-day window as
      // 0% clean / 147 reworked — a statement about the calendar, not the
      // work, since a clean delivery cannot possibly settle inside 7 days.
      if (Date.parse(p.unit.at) >= cutoff) {
        pending += 1;
      } else if (p.unit.rework_ref !== null) {
        reworked += 1;
      } else {
        clean += 1;
      }
    }

    // What a failure actually cost end-to-end: the delivery plus the fix that
    // reworked it. A 1.0 would mean fixes are free, which they never are.
    let origUsd = 0;
    let chainUsd = 0;
    for (const p of priced) {
      if (p.unit.rework_ref === null || Date.parse(p.unit.at) >= cutoff) continue;
      origUsd += p.usd;
      chainUsd += p.usd + (byRef.get(p.unit.rework_ref)?.usd ?? 0);
    }

    // Median delivery→fix interval, true median. The fix unit must itself be
    // in the window's units (byRef), which right-censors long fixes near the
    // edge — stated rather than papered over.
    const hours = priced
      .filter((p) => p.unit.rework_ref !== null && Date.parse(p.unit.at) < cutoff)
      .map((p) => {
        const fix = units.find((u) => u.ref === p.unit.rework_ref);
        if (!fix) return null;
        const h = (Date.parse(fix.at) - Date.parse(p.unit.at)) / 3_600_000;
        return Number.isFinite(h) && h >= 0 ? h : null;
      })
      .filter((h): h is number => h !== null)
      .sort((a, b) => a - b);
    const medianFix =
      hours.length === 0
        ? null
        : hours.length % 2 === 1
          ? hours[(hours.length - 1) / 2]
          : (hours[hours.length / 2 - 1] + hours[hours.length / 2]) / 2;

    // Days COVERED by deliveries, not the nominal window (same correction
    // effectiveDays applies to spend/day).
    const days = [...new Set(priced.map((p) => p.unit.at.slice(0, 10)))];
    const spanDays =
      days.length > 0
        ? Math.max(
            Math.round(
              (Date.parse(days.sort()[days.length - 1]) - Date.parse(days[0])) / 86_400_000,
            ) + 1,
            1,
          )
        : 0;

    const settled = clean + reworked;
    return {
      spend_usd: round2(totalUsd),
      deliveries: priced.length,
      settled,
      clean,
      reworked,
      pending,
      clean_rate: settled > 0 ? clean / settled : null,
      cost_per_clean: clean > 0 ? round2(totalUsd / clean) : null,
      waste_usd: round2(wasteUsd),
      open_tail_usd: round2(tailUsd),
      shipped_usd: round2(totalUsd - wasteUsd - tailUsd),
      rework_multiplier: origUsd > 0 ? Math.round((chainUsd / origUsd) * 100) / 100 : null,
      median_fix_hours: medianFix === null ? null : Math.round(medianFix * 10) / 10,
      deliveries_per_day: spanDays > 0 ? Math.round((priced.length / spanDays) * 10) / 10 : null,
    };
  }, dbPath);
}

export interface ArmCell {
  /** Share-weighted deliveries in this bucket (a weight, not a count). */
  n: number;
  clean_rate: number | null;
  reliable: boolean;
}

export interface ArmRow {
  arm: string;
  model: string;
  effort: string | null;
  /** Share-weighted settled deliveries this arm contributed to. */
  n: number;
  clean_rate: number | null;
  /** Segment dollars attributable to this arm, failures included. */
  usd: number;
  /** usd ÷ share-weighted clean deliveries — the Pareto x-axis. */
  cost_per_clean: number | null;
  reliable: boolean;
  /** By dispersion bucket — the difficulty axis that is NOT the estimator's
   *  own output (bucketing by SP would rank arms by the metric under test). */
  cells: Record<string, ArmCell>;
}

/** Below this many share-weighted deliveries, a cell is noise. */
export const ARM_MIN_N = 5;

/**
 * Per-(model, effort) performance against task difficulty.
 *
 * Two deliberate choices, both reactions to how the old matrices lied:
 *
 *  - **Difficulty is dispersion, not size.** The previous by-size matrix
 *    bucketed by story points — diff-size buckets — which is the very
 *    estimator these views are supposed to evaluate. Ranking arms by it is
 *    circular. Dispersion (distinct directories touched) is derived from the
 *    diff's file list, independent of the point estimate, and is the sharpest
 *    rework predictor in this data.
 *  - **Share-weighted, failure-inclusive.** An arm carries exactly its token
 *    share of each delivery's outcome and each delivery's dollars, so a
 *    delivery three arms touched is not counted three times, and the dollars
 *    burned on work that got reworked stay attached to the arms that burned
 *    them.
 *
 * This is OBSERVATIONAL. Arms are not randomly assigned to tasks here — the
 * operator picks them, and repo mix and calendar era move with that choice.
 * Read the rows as evidence to be explained, not as a ranking.
 */
export function armPerformance(
  window: QualityWindow = "all",
  tag: string | null = null,
  dbPath?: string,
): ArmRow[] {
  return withStore((db) => {
    const { units, priced } = costBase(db, window, tag);

    const cutoff = Date.now() - REWORK_WINDOW_DAYS * 86_400_000;
    const acc = new Map<
      string,
      { n: number; clean: number; usd: number; cells: Map<string, { n: number; clean: number }> }
    >();

    for (const p of priced) {
      // Age alone decides eligibility (see costOfOutput): counting young
      // reworked deliveries while their young clean siblings are still
      // pending would charge every arm for the failures and credit it for
      // none of the successes.
      const settled = Date.parse(p.unit.at) < cutoff;
      const isClean = p.unit.rework_ref === null;
      const bucket = dispersionBucket(p.unit.dirs);
      const segTok = [...p.arms.values()].reduce((t, a) => t + a.tok, 0);
      // Credit basis: role-weighted tokens; a segment whose every event is
      // down-weighted to zero falls back to raw volume (see credit.ts).
      const segWtok = [...p.arms.values()].reduce((t, a) => t + a.wtok, 0);

      for (const [arm, a] of p.arms) {
        const row = acc.get(arm) ?? { n: 0, clean: 0, usd: 0, cells: new Map() };
        row.usd += a.usd; // dollars count regardless of settlement
        if (settled && segTok > 0) {
          const share = segWtok > 0 ? a.wtok / segWtok : a.tok / segTok;
          row.n += share;
          if (isClean) row.clean += share;
          const cell = row.cells.get(bucket) ?? { n: 0, clean: 0 };
          cell.n += share;
          if (isClean) cell.clean += share;
          row.cells.set(bucket, cell);
        }
        acc.set(arm, row);
      }
    }

    return [...acc.entries()]
      .map(([arm, r]) => {
        const [model, effort] = arm.split(" / ");
        const cells: Record<string, ArmCell> = {};
        for (const b of DISPERSION_BUCKETS) {
          const c = r.cells.get(b.key);
          const n = c?.n ?? 0;
          cells[b.key] = {
            n: round2(n),
            clean_rate: n > 0 ? c!.clean / n : null,
            reliable: n >= ARM_MIN_N,
          };
        }
        return {
          arm,
          model,
          effort: effort === "—" ? null : effort,
          n: round2(r.n),
          clean_rate: r.n > 0 ? r.clean / r.n : null,
          usd: round2(r.usd),
          cost_per_clean: r.clean > 0 ? round2(r.usd / r.clean) : null,
          reliable: r.n >= ARM_MIN_N,
          cells,
        };
      })
      .sort((a, b) => b.n - a.n);
  }, dbPath);
}

/**
 * The frontier as a CONVEX HULL, not merely the non-dominated set.
 *
 * Kapoor & Stroebl (arXiv 2407.01502, Appendix A.1): "We define the Pareto
 * frontier as the set of points (agents) that are non-dominated by any other
 * agent in terms of mean cost and accuracy. The frontier is constrained to be
 * convex, meaning if two agents lie next to each other on the frontier, any
 * linear combination of these agents should also yield a point that lies on
 * the frontier curve." The justification is that you can always interpolate
 * between two arms by using A a fraction p of the time and B the rest — so an
 * arm a MIXTURE beats is not on the frontier, even though no single arm
 * dominates it. HAL (arXiv 2510.11977, Fig. 2) adds the origin: "one can
 * always choose not to deploy an agent, achieving zero accuracy at zero cost."
 *
 * Simple non-domination — what this returned before — yields a strict
 * superset and quietly keeps arms both papers exclude.
 */
export function paretoFrontier(rows: ArmRow[]): string[] {
  const pts = rows
    .filter(
      (r): r is ArmRow & { cost_per_clean: number; clean_rate: number } =>
        r.reliable && r.cost_per_clean !== null && r.clean_rate !== null,
    )
    .map((r) => ({ arm: r.arm, x: r.cost_per_clean, y: r.clean_rate }))
    .sort((a, b) => a.x - b.x || b.y - a.y);
  if (pts.length === 0) return [];

  // Upper-left hull over {(cost, clean rate)} ∪ {(0,0)}: walk cheapest-first,
  // keeping only points that turn the boundary upward at a non-increasing
  // slope. A point whose slope from the previous hull member is no better
  // than the next one's sits under the chord between them — i.e. under a
  // blend of those two arms.
  const hull: { arm: string; x: number; y: number }[] = [{ arm: "", x: 0, y: 0 }];
  for (const p of pts) {
    if (p.y <= hull[hull.length - 1].y) continue; // never worth more money for less
    while (hull.length > 1) {
      const a = hull[hull.length - 2];
      const b = hull[hull.length - 1];
      const slopeAB = (b.y - a.y) / (b.x - a.x || 1e-9);
      const slopeAP = (p.y - a.y) / (p.x - a.x || 1e-9);
      if (slopeAP >= slopeAB) hull.pop();
      else break;
    }
    hull.push(p);
  }
  return hull.slice(1).map((p) => p.arm);
}

export interface ArmCurve {
  arm: string;
  /** Settled deliveries this arm contributed to (share-weighted). */
  n: number;
  /** Cumulative clean-delivery share reachable at budget b. */
  at: (b: number) => number;
  /** Normalized area under that curve over [0, cap] — 0..1, higher better. */
  auc: number;
  /** The arm's CLEAN deliveries as {usd, share}, ascending by usd. */
  costs: { usd: number; share: number }[];
}

/**
 * Cost curve per arm — the SWE-Effi shape (arXiv 2509.09853, §3.2):
 * "we plot the cumulative number of resolved tasks … against the consumption
 * of a specific core metric … The resulting AUC is then normalized to a score
 * between 0 and 1, providing a single, comparable measure of efficiency under
 * a defined budget."
 *
 *     R(b) = share of this arm's settled deliveries that were CLEAN and cost ≤ b
 *     AUC  = (1/cap) · ∫₀^cap R(b) db
 *
 * This is what a mean cannot say. Two arms with the same $/clean can have
 * completely different shapes: one delivering steadily, another delivering
 * nothing until a large budget. A delivery that was reworked never enters the
 * numerator at any budget, so failures drag the curve down across the whole
 * range rather than being averaged away.
 *
 * IMPLEMENTATION CHOICES THE PAPER LEAVES OPEN (it never writes the equation;
 * its leaderboard code is unpublished). We integrate over LINEAR b, which is
 * the only reading consistent with normalizing by the cap; SWE-Effi's own
 * figures plot the x axis on a log scale. Their caps are benchmark-scale
 * ($1.00/issue); ours are derived from this fleet's own distribution, since a
 * delivery here costs orders of magnitude more.
 */
export function costCurve(
  window: QualityWindow = "all",
  tag: string | null = null,
  dbPath?: string,
  capUsd?: number,
): { cap: number; arms: ArmCurve[]; coverage: { covered: number; settled: number } } {
  return withStore((db) => {
    const { units, priced } = costBase(db, window, tag);

    const cutoff = Date.now() - REWORK_WINDOW_DAYS * 86_400_000;
    const acc = new Map<string, { n: number; costs: { usd: number; share: number }[] }>();

    // Coverage: settled deliveries the curve can speak for vs all settled.
    // Counted from UNITS, not from priced segments — a repo with no events
    // at all never enters the segment walk, and those are exactly the
    // deliveries the coverage line exists to disclose (mostly the
    // pre-billable era). Same pattern as the outcome anchors.
    const settledAll = units.filter((u) => Date.parse(u.at) < cutoff).length;
    let covered = 0;

    for (const p of priced) {
      if (Date.parse(p.unit.at) >= cutoff) continue; // pending: not yet judgeable
      const clean = p.unit.rework_ref === null;
      const segTok = [...p.arms.values()].reduce((t, a) => t + a.tok, 0);
      if (segTok <= 0) continue;
      const segWtok = [...p.arms.values()].reduce((t, a) => t + a.wtok, 0);
      covered += 1;
      for (const [arm, a] of p.arms) {
        // Same credit basis as armPerformance: role-weighted, raw fallback.
        const share = segWtok > 0 ? a.wtok / segWtok : a.tok / segTok;
        const row = acc.get(arm) ?? { n: 0, costs: [] };
        row.n += share;
        // The arm's own slice of this delivery — BOTH its cost and its
        // weight. Counting the delivery whole while dividing by a
        // share-weighted denominator drove R(b) over 100%.
        if (clean) row.costs.push({ usd: a.usd, share });
        acc.set(arm, row);
      }
    }

    const every = [...acc.values()]
      .flatMap((r) => r.costs.map((c) => c.usd))
      .sort((a, b) => a - b);
    // Default cap: the 95th percentile of observed per-delivery cost, so the
    // curve covers the fleet without one runaway delivery flattening it.
    const cap =
      capUsd ?? (every.length > 0 ? Math.max(every[Math.floor(every.length * 0.95)], 1) : 1);

    const arms: ArmCurve[] = [...acc.entries()]
      // Below one whole (share-weighted) delivery an "arm" is attribution
      // dust: its rounded AUC can even exceed R(cap). Not a measurement.
      .filter(([, r]) => r.n >= 1)
      .map(([arm, r]) => {
        const costs = [...r.costs].sort((a, b) => a.usd - b.usd);
        const at = (b: number): number =>
          r.n > 0
            ? costs.reduce((t, c) => t + (c.usd <= b ? c.share : 0), 0) / r.n
            : 0;
        // Piecewise-constant R(b): it steps at each delivery cost and holds
        // until the next, so the integral is an exact sum of rectangles.
        let area = 0;
        let prev = 0;
        let hits = 0;
        for (const c of costs) {
          if (c.usd > cap) break;
          area += (hits / Math.max(r.n, 1e-9)) * (c.usd - prev);
          hits += c.share;
          prev = c.usd;
        }
        area += (hits / Math.max(r.n, 1e-9)) * Math.max(cap - prev, 0);
        return { arm, n: round2(r.n), at, auc: Math.round((area / cap) * 1000) / 1000, costs };
      })
      .sort((a, b) => b.auc - a.auc);

    return { cap: round2(cap), arms, coverage: { covered, settled: settledAll } };
  }, dbPath);
}

export interface PricePoint {
  model: string;
  family: "anthropic" | "openai" | "other";
  /** $ per clean delivery at LIST rates, all efforts of the model pooled. */
  costPerClean: number;
  /** Share-weighted settled deliveries behind the cost axis. */
  n: number;
  /** CI first-pass rate from the crew gates (the OTHER axis's source). */
  ciRate: number;
  /** CI gates behind that rate. */
  ciN: number;
  /** True when this model's spend is subscription-billed, so the cost axis
   *  is a list price, not cash. Measured 2026-08-07 in crew's own ledger:
   *  claude ($35,132) AND codex ($23,735) list-spend are both flat-fee;
   *  only proxy traffic meters. Every major point therefore carries the
   *  same caveat — which is itself the finding. */
  listPriced: boolean;
}

/** Agents whose traffic is metered per-call — cash prices, no whisker. */
const METERED_MODEL_PREFIXES = ["deepseek", "glm", "kimi", "gemini"];

/**
 * The two-axis join behind "two ways to win": cost-efficiency per surviving
 * commit (git + telemetry, list-priced) against CI first-pass rate (crew
 * gates). DIFFERENT SOURCES PER AXIS, deliberately — the axes disagree in an
 * informative way, and each is labeled with its own n.
 *
 * Model-level, not arm-level: CI gates attribute to a model (crew records no
 * effort on the gate), so pooling arms is the honest grain for this chart.
 * Floors: ≥5 share-weighted deliveries AND ≥5 CI gates, or the point is
 * omitted — a quadrant position from three samples is noise with a color.
 */
export function priceVsFirstPass(
  arms: ArmRow[],
  gates: { model: string; ci_pass: number; ci_fail: number; ci_pass_rate: number | null }[],
): PricePoint[] {
  const byModel = new Map<string, { usd: number; clean: number; n: number }>();
  for (const a of arms) {
    const m = byModel.get(a.model) ?? { usd: 0, clean: 0, n: 0 };
    m.usd += a.usd;
    m.n += a.n;
    if (a.clean_rate !== null) m.clean += a.clean_rate * a.n;
    byModel.set(a.model, m);
  }
  const gateByModel = new Map(gates.map((g) => [g.model, g]));

  const out: PricePoint[] = [];
  for (const [model, m] of byModel) {
    const g = gateByModel.get(model);
    if (!g) continue;
    const ciN = g.ci_pass + g.ci_fail;
    if (m.n < 5 || m.clean <= 0 || ciN < 5 || g.ci_pass_rate === null) continue;
    const family = model.startsWith("claude")
      ? "anthropic"
      : model.startsWith("gpt") || model.startsWith("codex")
        ? "openai"
        : "other";
    out.push({
      model,
      family,
      costPerClean: round2(m.usd / m.clean),
      n: round2(m.n),
      ciRate: g.ci_pass_rate,
      ciN,
      listPriced: !METERED_MODEL_PREFIXES.some((p) => model.startsWith(p)),
    });
  }
  return out.sort((a, b) => a.costPerClean - b.costPerClean);
}

export interface ArmPricePoint {
  /** "model / effort", the same label armPerformance uses. */
  arm: string;
  model: string;
  effort: string;
  family: string;
  costPerClean: number;
  /** Share-weighted deliveries behind the price. */
  n: number;
  /** Local first-pass rate for this arm. */
  rate: number;
  /** Local test/build runs behind the rate — the evidence. */
  runs: number;
  listPriced: boolean;
}

/**
 * Two ways to win, at ARM grain: price per clean delivery against the arm's
 * own local first-pass rate.
 *
 * The CI-gate version of this chart is stuck at model grain — crew's
 * node_executions records no effort, so every arm of a model would repeat one
 * rate. Both axes here are arm-level and neither needs the pipeline: cost
 * comes from git plus our own token telemetry, correctness from the harness
 * hooks. CI remains on the page as an independent cross-check in Outcome
 * Anchors, where its model grain is the honest one.
 */
export function priceVsLocalFirstPass(
  arms: ArmRow[],
  first: { model: string; effort: string; rate: number; attempts: number }[],
): ArmPricePoint[] {
  const rateByArm = new Map(first.map((f) => [`${f.model} / ${f.effort}`, f]));

  const out: ArmPricePoint[] = [];
  for (const a of arms) {
    if (!a.reliable || a.cost_per_clean === null) continue;
    const f = rateByArm.get(a.arm);
    if (f === undefined) continue;
    const family = a.model.startsWith("claude")
      ? "anthropic"
      : a.model.startsWith("gpt") || a.model.startsWith("codex")
        ? "openai"
        : "other";
    out.push({
      arm: a.arm,
      model: a.model,
      effort: f.effort,
      family,
      costPerClean: a.cost_per_clean,
      n: round2(a.n),
      rate: f.rate,
      runs: f.attempts,
      listPriced: !METERED_MODEL_PREFIXES.some((p) => a.model.startsWith(p)),
    });
  }
  return out.sort((x, y) => x.costPerClean - y.costPerClean);
}

export interface CostTrendWeek {
  week: string;
  /** Window spend that week ÷ clean deliveries that week; null until the
   *  week has FULLY aged out — see costTrend for why a partly-settled week
   *  cannot be divided. */
  costPerClean: number | null;
  clean: number;
  reworked: number;
  pending: number;
  usd: number;
}

/**
 * The headline over time: weekly $ per clean delivery, same rules as
 * costOfOutput (failure-inclusive within the week, pending excluded from the
 * denominator and shown as pending). Weeks with no settled clean work carry
 * null — the chart breaks rather than interpolating, the same honesty rule
 * as every other trend here.
 */
export function costTrend(
  window: QualityWindow = "all",
  tag: string | null = null,
  dbPath?: string,
): CostTrendWeek[] {
  return withStore((db) => {
    const { units, priced } = costBase(db, window, tag);
    const cutoff = Date.now() - REWORK_WINDOW_DAYS * 86_400_000;

    const weeks = new Map<string, { usd: number; clean: number; reworked: number; pending: number }>();
    for (const p of priced) {
      const wk = weekStartOf(p.unit.at);
      if (wk === null) continue;
      const acc = weeks.get(wk) ?? { usd: 0, clean: 0, reworked: 0, pending: 0 };
      acc.usd += p.usd;
      if (Date.parse(p.unit.at) >= cutoff) acc.pending += 1;
      else if (p.unit.rework_ref !== null) acc.reworked += 1;
      else acc.clean += 1;
      weeks.set(wk, acc);
    }

    // A week is judgeable only once its LAST delivery has cleared the rework
    // window: weekStart + one week of deliveries + one window of settling.
    //
    // Dividing earlier mixes a complete numerator by a partial denominator.
    // Seen live: a week held 414 deliveries with 401 still inside the window,
    // so the whole week's $10,098 was divided by the 5 that had settled clean
    // and the chart printed $2,020/clean beside an $86 KPI. The rate was not
    // wrong about those five — it was answering a different question than the
    // one the axis claims.
    const judgeableBefore = Date.now() - (7 + REWORK_WINDOW_DAYS) * 86_400_000;

    return [...weeks.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([week, w]) => ({
        week,
        costPerClean:
          w.clean > 0 && Date.parse(week + "T00:00:00") <= judgeableBefore
            ? round2(w.usd / w.clean)
            : null,
        clean: w.clean,
        reworked: w.reworked,
        pending: w.pending,
        usd: round2(w.usd),
      }));
  }, dbPath);
}

/** Monday of the ISO week containing an ISO timestamp (local day). */
function weekStartOf(ts: string): string | null {
  const t = Date.parse(ts);
  if (Number.isNaN(t)) return null;
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * Favicon burn state, on the OUTPUT basis: the last two settled weeks'
 * $ per clean delivery. The old basis was tokens/SP — a size unit. Direction
 * only; a single week's wobble should not repaint the tab.
 */
export function outputBurnState(dbPath?: string): "improving" | "elevated" | "nominal" | "no_data" {
  const settled = costTrend(90, null, dbPath).filter((w) => w.costPerClean !== null);
  if (settled.length < 2) return "no_data";
  const cur = settled[settled.length - 1].costPerClean as number;
  const prev = settled[settled.length - 2].costPerClean as number;
  if (prev <= 0) return "no_data";
  const ratio = cur / prev;
  if (ratio > 1.25) return "elevated";
  if (ratio < 0.8) return "improving";
  return "nominal";
}
