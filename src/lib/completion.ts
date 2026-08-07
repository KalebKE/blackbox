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
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

interface Priced {
  unit: UnitShares;
  usd: number;
  /** arm key -> { usd, tok } within this unit's segment. */
  arms: Map<string, { usd: number; tok: number }>;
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
  // fatal here, where the total must reconcile with fleet spend. Preference
  // goes to a tag that actually delivered, so spend lands in the segment of
  // the repo it shipped to; everything else falls through to the tail.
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
                ORDER BY (t.tag IN (${[...repoTags].map(() => "?").join(",") || "''"})) DESC, t.tag
                LIMIT 1) AS tag,
              e.model AS model, e.ts AS ts, e.agent AS agent,
              COALESCE(e.input_tokens,0) i, COALESCE(e.output_tokens,0) o,
              COALESCE(e.cache_read_tokens,0) cr, COALESCE(e.cache_write_tokens,0) cw,
              COALESCE(e.cache_write_1h_tokens,0) cw1, COALESCE(e.reasoning_tokens,0) r,
              e.requested_effort AS effort, e.cost_usd_reported AS reported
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
  }[];

  const priceOf = (row: (typeof rows)[number]): number => {
    if (local.includes(row.agent ?? "")) return 0; // shadow dollars are not spend
    if (row.reported !== null) return row.reported;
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
      const arms = new Map<string, { usd: number; tok: number }>();
      while (i < evs.length && evs[i].ts <= unit.at) {
        const row = evs[i];
        const cost = priceOf(row);
        usd += cost;
        const key = armKey(row.model, row.effort);
        const acc = arms.get(key) ?? { usd: 0, tok: 0 };
        acc.usd += cost;
        acc.tok += row.i + row.o + row.cr + row.cw + row.r;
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
    const rates = allModelRates(db);
    const epochs = rateEpochs(rates);
    const all = unitModelShares(db, window);
    const units = tag === null ? all : all.filter((u) => u.project.toLowerCase() === tag);

    const { priced, tailUsd, totalUsd } = pricedSegments(db, units, window, tag, rates, epochs);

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
    const rates = allModelRates(db);
    const epochs = rateEpochs(rates);
    const all = unitModelShares(db, window);
    const units = tag === null ? all : all.filter((u) => u.project.toLowerCase() === tag);
    const { priced } = pricedSegments(db, units, window, tag, rates, epochs);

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

      for (const [arm, a] of p.arms) {
        const row = acc.get(arm) ?? { n: 0, clean: 0, usd: 0, cells: new Map() };
        row.usd += a.usd; // dollars count regardless of settlement
        if (settled && segTok > 0) {
          const share = a.tok / segTok;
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
 * The non-dominated arms: nothing else is BOTH cheaper per clean delivery and
 * cleaner. Everything off the frontier is strictly beaten by something on it,
 * which is the only comparison a two-axis metric can honestly support.
 */
export function paretoFrontier(rows: ArmRow[]): string[] {
  const usable = rows.filter(
    (r): r is ArmRow & { cost_per_clean: number; clean_rate: number } =>
      r.reliable && r.cost_per_clean !== null && r.clean_rate !== null,
  );
  return usable
    .filter(
      (r) =>
        !usable.some(
          (o) =>
            o.arm !== r.arm &&
            o.cost_per_clean <= r.cost_per_clean &&
            o.clean_rate >= r.clean_rate &&
            (o.cost_per_clean < r.cost_per_clean || o.clean_rate > r.clean_rate),
        ),
    )
    .map((r) => r.arm);
}
