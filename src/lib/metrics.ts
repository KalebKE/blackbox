import type Database from "better-sqlite3";
import { localAgents } from "./config";
import { unitModelShares } from "./quality";
import { costFromRates, matchAt, ZERO_RATE } from "./rates";
import {
  allModelRates,
  countUsageEvents,
  countWorkUnits,
  rateEpochs,
  withStore,
  type RateBook,
} from "./store";

/**
 * Compatibility metrics for CLI fleet summaries and parity checks.
 *
 * The headline lens is waste-inclusive: `tokens_total` counts every tag's
 * tokens, divided by story points delivered in the window. Cost honors
 * per-row `cost_usd_reported` when POSITIVE (push/litellm sources) and
 * otherwise prices tokens via `model_rates`.
 *
 * `window` is a day count or "all". ISO8601 UTC strings sort
 * lexicographically, so string >= cutoff is a valid time filter.
 */

export type MetricsWindow = number | "all";

export interface FleetSummary {
  window: MetricsWindow;
  tokens_total: number;
  sp_delivered: number;
  tokens_per_sp: number;
  /** REAL money only — local shadow dollars are excluded. */
  cost_usd: number;
  /** What local-model usage WOULD have cost at market rates ($0 actually paid). */
  shadow_cost_usd: number;
  cost_per_sp: number;
  sp_per_day: number;
  spend_per_day: number;
  cache_hit_ratio: number;
  delivered_days: number;
  tag: string | null;
}

export interface BreakdownRow {
  key: string;
  tokens: number;
  /** REAL money only — same basis as FleetSummary.cost_usd, so the column
   *  reconciles with the KPI instead of mixing in local shadow dollars. */
  cost_usd: number;
  /** What LOCAL usage in this group would have cost at market rates. */
  shadow_usd: number;
  cache_hit_ratio: number;
  sp: number;
  cost_per_sp?: number | null;
}

interface Group {
  key: string;
  tokens: number;
  cost: number;
  /** Portion of cost from LOCAL agents priced at market SHADOW rates. */
  shadow: number;
  input: number;
  cache_read: number;
}

/**
 * Local midnight `n` days ago. `setDate` walks CALENDAR days, so this is
 * DST-correct where adding 86_400_000ms is not.
 */
function localMidnight(daysAgo: number): Date {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - daysAgo);
  return d;
}

/** `YYYY-MM-DD` in LOCAL time (`toISOString` would give the UTC day). */
function localDay(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * SQL day bucket in LOCAL time. Timestamps are stored as the source wrote
 * them — always UTC — so a bare `substr(ts,1,10)` books US evening work to
 * tomorrow's bar. `datetime(…,'localtime')` reads the machine's zone, which
 * is the zone whose "day" the operator actually means.
 */
function dayExpr(col: string): string {
  return `substr(datetime(${col}, 'localtime'), 1, 10)`;
}

/**
 * Window predicate. A numeric window cuts at LOCAL MIDNIGHT of the first day
 * in range, not at an instant `n × 24h` ago: the day range this pairs with is
 * calendar days, and an instant cutoff let boundary-day events pass the SQL
 * filter with no bar to land on (measured 1.7% of a 30-day window silently
 * missing from the charts while the KPIs counted it).
 */
function windowClause(
  col: string,
  window: MetricsWindow,
): { clause: string; binds: string[] } {
  if (window === "all") return { clause: "", binds: [] };
  return {
    clause: `WHERE ${col} >= ?`,
    binds: [windowCutoffIso(window) as string],
  };
}

/**
 * The instant a numeric window starts — local midnight of its first day.
 * Exported so other modules cut on exactly the same boundary; two modules
 * with their own idea of "30 days" is how a KPI and a chart end up covering
 * different ranges.
 */
export function windowCutoffIso(window: MetricsWindow): string | null {
  return window === "all" ? null : localMidnight(window - 1).toISOString();
}

function joinWhere(clause: string, pred: string): string {
  if (clause === "") return `WHERE ${pred}`;
  return `WHERE ${pred} AND ${clause.slice("WHERE ".length)}`;
}

// Agents whose usage costs $0 in reality — priced dollars are shadow.
// Names come pre-validated (^[a-z0-9._-]+$) from config; safe to inline.
function localAgentsSql(): string {
  return `(${localAgents()
    .map((a) => `'${a}'`)
    .join(", ")})`;
}

/**
 * SQL expression bucketing an event's `ts` into the rate epoch in force at
 * that moment — the boundaries are the distinct `effective_date`s in the rate
 * book, so this adds one GROUP BY dimension per *price change*, not per day.
 * A single-epoch book (the common case) degenerates to a constant.
 *
 * Dates come from our own `model_rates.effective_date` and are ISO-shaped;
 * quotes are stripped defensively since this is string-built SQL.
 */
function epochCol(epochs: string[], a: string): string {
  const q = (d: string) => `'${d.replace(/'/g, "")}'`;
  if (epochs.length <= 1) return q(epochs[0] ?? "1970-01-01");
  const whens = epochs
    .slice(1)
    .map((d, i) => `WHEN ${a}ts < ${q(d)} THEN ${q(epochs[i])}`)
    .join(" ");
  // NULL ts fails every `<` comparison and would fall to the ELSE (newest,
  // usually priciest) epoch — undated rows get the conservative floor instead,
  // matching inForce's oldest-row fallback.
  return `CASE WHEN ${a}ts IS NULL THEN ${q(epochs[0])} ${whens} ELSE ${q(epochs[epochs.length - 1])} END`;
}

// Column expression (parameterized by table alias) shared by every aggregate.
function sumCols(a: string, epochs: string[]): string {
  return `
    SUM(CASE WHEN COALESCE(${a}cost_usd_reported, 0) = 0 THEN ${a}input_tokens ELSE 0 END) AS p_input,
    SUM(CASE WHEN COALESCE(${a}cost_usd_reported, 0) = 0 THEN ${a}output_tokens ELSE 0 END) AS p_output,
    SUM(CASE WHEN COALESCE(${a}cost_usd_reported, 0) = 0 THEN ${a}cache_read_tokens ELSE 0 END) AS p_cache_read,
    SUM(CASE WHEN COALESCE(${a}cost_usd_reported, 0) = 0 THEN ${a}cache_write_tokens ELSE 0 END) AS p_cache_write,
    SUM(CASE WHEN COALESCE(${a}cost_usd_reported, 0) = 0 THEN COALESCE(${a}cache_write_1h_tokens, 0) ELSE 0 END) AS p_cache_write_1h,
    SUM(CASE WHEN COALESCE(${a}cost_usd_reported, 0) = 0 THEN ${a}reasoning_tokens ELSE 0 END) AS p_reasoning,
    COALESCE(SUM(CASE WHEN ${a}cost_usd_reported > 0 THEN ${a}cost_usd_reported END), 0) AS reported,
    -- COALESCE per column: SQL NULL propagates through +, so one NULL token
    -- column would drop the WHOLE row from the token total while its cost
    -- still counted.
    SUM(COALESCE(${a}input_tokens, 0) + COALESCE(${a}output_tokens, 0)
      + COALESCE(${a}cache_read_tokens, 0) + COALESCE(${a}cache_write_tokens, 0)
      + COALESCE(${a}reasoning_tokens, 0)) AS tokens_all,
    SUM(COALESCE(${a}input_tokens, 0)) AS input_all,
    SUM(COALESCE(${a}cache_read_tokens, 0)) AS cache_read_all,
    (${a}agent IN ${localAgentsSql()}) AS is_local,
    ${epochCol(epochs, a)} AS epoch
  `;
}

interface AggRow {
  grp: string | null;
  model: string | null;
  is_local: number | null;
  epoch: string | null;
  p_input: number | null;
  p_output: number | null;
  p_cache_read: number | null;
  p_cache_write: number | null;
  p_cache_write_1h: number | null;
  p_reasoning: number | null;
  reported: number | null;
  tokens_all: number | null;
  input_all: number | null;
  cache_read_all: number | null;
}

// Models that resolved to ZERO_RATE with real token volume — warned once per
// process so silent-$0 pricing (unknown/NULL model, unpriced local model)
// leaves a trace instead of quietly deflating cost_per_*.
const warnedZeroRate = new Set<string>();

function foldRows(
  db: Database.Database,
  sql: string,
  binds: unknown[],
  rates: RateBook,
): Group[] {
  const rows = db.prepare(sql).all(...binds) as AggRow[];
  const acc = new Map<string, Group>();
  for (const r of rows) {
    const rate = matchAt(rates, r.model ?? "", r.epoch ?? "1970-01-01");
    // Only the tokens WE have to price matter here. A model with no rate row
    // whose every row carries a positive reported cost is fully costed by the
    // proxy — warning "priced at $0" about it is simply false, and it cried
    // wolf on every scan for glm-4.7, the gemini models and deepseek.
    const needsRate =
      (r.p_input ?? 0) + (r.p_output ?? 0) + (r.p_cache_read ?? 0) > 0;
    if (rate === ZERO_RATE && needsRate && !r.is_local) {
      const m = r.model ?? "(null)";
      if (!warnedZeroRate.has(m)) {
        warnedZeroRate.add(m);
        console.warn(`[blackbox] model "${m}" has no rate — priced at $0`);
      }
    }
    const priced = costFromRates(rate, {
      input_tokens: r.p_input ?? 0,
      output_tokens: r.p_output ?? 0,
      cache_read_tokens: r.p_cache_read ?? 0,
      cache_write_tokens: r.p_cache_write ?? 0,
      cache_write_1h_tokens: r.p_cache_write_1h ?? 0,
      reasoning_tokens: r.p_reasoning ?? 0,
    });
    const cost = priced + (r.reported ?? 0);
    const shadow = r.is_local ? cost : 0;
    const key = r.grp ?? "unknown";
    const g = acc.get(key);
    if (g) {
      g.tokens += r.tokens_all ?? 0;
      g.cost += cost;
      g.shadow += shadow;
      g.input += r.input_all ?? 0;
      g.cache_read += r.cache_read_all ?? 0;
    } else {
      acc.set(key, {
        key,
        tokens: r.tokens_all ?? 0,
        cost,
        shadow,
        input: r.input_all ?? 0,
        cache_read: r.cache_read_all ?? 0,
      });
    }
  }
  return [...acc.values()];
}

function cacheRatio(g: { input: number; cache_read: number }): number {
  const denom = g.input + g.cache_read;
  return denom > 0 ? g.cache_read / denom : 0;
}

const round = (n: number, places: number): number => {
  const f = 10 ** places;
  return Math.round(n * f) / f;
};

const safeDiv = (n: number, d: number): number => (d === 0 ? 0 : n / d);

/** Fleet summary; with a tag the whole summary is scoped to that tag. */
export function fleetSummary(
  window: MetricsWindow = "all",
  tag: string | null = null,
  dbPath?: string,
): FleetSummary {
  return withStore((db) => {
    const rates = allModelRates(db);
    const epochs = rateEpochs(rates);

    let groups: Group[];
    if (tag == null) {
      const { clause, binds } = windowClause("ts", window);
      groups = foldRows(
        db,
        `SELECT 'all' AS grp, model, ${sumCols("", epochs)} FROM usage_events ${clause} GROUP BY grp, model, is_local, epoch`,
        binds,
        rates,
      );
    } else {
      const { clause, binds } = windowClause("e.ts", window);
      groups = foldRows(
        db,
        `SELECT 'all' AS grp, e.model AS model, ${sumCols("e.", epochs)}
         FROM usage_events e JOIN usage_event_tags t ON t.event_id = e.id
         ${joinWhere(clause, "t.tag = ?")}
         GROUP BY grp, e.model, is_local, epoch`,
        [tag, ...binds],
        rates,
      );
    }

    const total = groups[0] ?? {
      key: "all",
      tokens: 0,
      cost: 0,
      shadow: 0,
      input: 0,
      cache_read: 0,
    };
    const { sp, deliveredDays } = spDelivered(db, window, tag);
    const days = effectiveDays(db, window, tag);
    const realCost = total.cost - total.shadow;

    return {
      window,
      tokens_total: total.tokens,
      sp_delivered: round(sp, 1),
      tokens_per_sp: Math.round(safeDiv(total.tokens, sp)),
      cost_usd: round(realCost, 2),
      shadow_cost_usd: round(total.shadow, 2),
      cost_per_sp: round(safeDiv(realCost, sp), 2),
      sp_per_day: round(safeDiv(sp, days), 2),
      spend_per_day: round(safeDiv(realCost, days), 2),
      cache_hit_ratio: round(cacheRatio(total), 4),
      delivered_days: deliveredDays,
      tag,
    };
  }, dbPath);
}

function spDelivered(
  db: Database.Database,
  window: MetricsWindow,
  tag: string | null,
): { sp: number; deliveredDays: number } {
  // `delivered_at IS NOT NULL` is implied by a numeric window's `>= ?` but
  // NOT by "all" — without it, in-flight units inflate the all-time SP
  // denominator that dailySp (which always filters) never counted.
  if (tag == null) {
    const { clause, binds } = windowClause("delivered_at", window);
    const row = db
      .prepare(
        `SELECT COALESCE(SUM(points), 0) AS sp, COUNT(DISTINCT ${dayExpr("delivered_at")}) AS days
         FROM work_units ${joinWhere(clause, "delivered_at IS NOT NULL")}`,
      )
      .get(...binds) as { sp: number; days: number };
    return { sp: row.sp, deliveredDays: row.days ?? 0 };
  }
  const { clause, binds } = windowClause("w.delivered_at", window);
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(w.points), 0) AS sp, COUNT(DISTINCT ${dayExpr("w.delivered_at")}) AS days
       FROM work_units w JOIN work_unit_tags wt ON wt.work_unit_id = w.id
       ${joinWhere(clause, "wt.tag = ? AND w.delivered_at IS NOT NULL")}`,
    )
    .get(tag, ...binds) as { sp: number; days: number };
  return { sp: row.sp, deliveredDays: row.days ?? 0 };
}

/**
 * Days the per-day rates divide by: the days the store actually COVERS, not
 * the days asked for. A 30-day window over a store holding 4 days of history
 * used to divide by 30 and report 1/7th of the real daily burn.
 *
 * The span covers usage AND deliveries — tokens are routinely burned before
 * (and after) anything ships, so spanning deliveries alone shrank the
 * denominator and inflated spend/day.
 */
function effectiveDays(
  db: Database.Database,
  window: MetricsWindow,
  tag: string | null,
): number {
  const row = (
    tag == null
      ? db
          .prepare(
            `SELECT MIN(lo) AS lo, MAX(hi) AS hi FROM (
               SELECT MIN(delivered_at) AS lo, MAX(delivered_at) AS hi FROM work_units
               UNION ALL SELECT MIN(ts), MAX(ts) FROM usage_events)`,
          )
          .get()
      : db
          .prepare(
            `SELECT MIN(lo) AS lo, MAX(hi) AS hi FROM (
               SELECT MIN(w.delivered_at) AS lo, MAX(w.delivered_at) AS hi
                 FROM work_units w JOIN work_unit_tags wt ON wt.work_unit_id = w.id
                 WHERE wt.tag = ?
               UNION ALL
               SELECT MIN(e.ts), MAX(e.ts)
                 FROM usage_events e JOIN usage_event_tags t ON t.event_id = e.id
                 WHERE t.tag = ?)`,
          )
          .get(tag, tag)
  ) as { lo: string | null; hi: string | null };

  // Calendar days SPANNED, not elapsed 24h periods: usage from the evening of
  // the 1st to the morning of the 31st covers 31 days of work, not 29.6.
  const covered =
    row.lo && row.hi
      ? Math.max(
          Math.round(
            (fromLocalDay(localDay(new Date(Date.parse(row.hi)))).getTime() -
              fromLocalDay(localDay(new Date(Date.parse(row.lo)))).getTime()) /
              86_400_000,
          ) + 1,
          1,
        )
      : 1;
  return typeof window === "number"
    ? Math.min(Math.max(window, 1), covered)
    : covered;
}

/**
 * Attributed tokens + cost by model, descending by cost, with sp +
 * cost_per_sp. Model SP attribution: each repo's timeline is partitioned by
 * its deliveries, and each unit's points split across models proportionally
 * to their token contribution in that segment (matched through the shared
 * repo tag). Segments without tagged usage leave points unattributed.
 */
export function byModel(
  window: MetricsWindow = "all",
  dbPath?: string,
): BreakdownRow[] {
  return withStore((db) => {
    const spMap = spByModelAttributed(db, window);
    return breakdown(db, window, "model").map((row) => {
      const sp = spMap.get(row.key) ?? 0;
      return {
        ...row,
        sp,
        cost_per_sp: sp > 0 ? round(row.cost_usd / sp, 2) : null,
      };
    });
  }, dbPath);
}

/**
 * Attributed tokens + cost by source, with sp. SP is attributed by
 * work-unit source, not by harness — today all work units are crew WIs, so
 * transcript sources honestly show 0 SP until interactive/push sources
 * register work units.
 */
export function bySource(
  window: MetricsWindow = "all",
  dbPath?: string,
): BreakdownRow[] {
  return withStore((db) => {
    const spMap = spByGroup(db, window, "source");
    const rows = breakdown(db, window, "source").map((row) => ({
      ...row,
      sp: spMap.get(row.key) ?? 0,
    }));
    return withSpOnlyRows(rows, spMap);
  }, dbPath);
}

// A group can deliver SP without burning tokens under its own name (git work
// units: the tokens live under claude/codex/skeleton-crew). Give such groups
// a zero-token row so their SP is visible.
function withSpOnlyRows(
  rows: BreakdownRow[],
  spMap: Map<string, number>,
): BreakdownRow[] {
  const seen = new Set(rows.map((r) => r.key));
  for (const [key, sp] of spMap) {
    if (!seen.has(key) && sp > 0) {
      rows.push({
        key,
        tokens: 0,
        cost_usd: 0,
        shadow_usd: 0,
        cache_hit_ratio: 0,
        sp,
      });
    }
  }
  return rows;
}

/**
 * Attributed tokens + cost by tag (multi-tag: an event counts under EACH of
 * its tags, so the column sum can exceed the fleet total).
 */
export function byTag(
  window: MetricsWindow = "all",
  dbPath?: string,
): BreakdownRow[] {
  return withStore((db) => {
    const rates = allModelRates(db);
    const epochs = rateEpochs(rates);
    const { clause, binds } = windowClause("e.ts", window);
    const spMap = spByGroup(db, window, "tag");

    const rows = foldRows(
      db,
      `SELECT t.tag AS grp, e.model AS model, ${sumCols("e.", epochs)}
       FROM usage_events e JOIN usage_event_tags t ON t.event_id = e.id
       ${clause}
       GROUP BY grp, e.model, is_local, epoch`,
      binds,
      rates,
    )
      .map((g) => ({
        key: g.key,
        tokens: g.tokens,
        cost_usd: round(g.cost - g.shadow, 2),
        shadow_usd: round(g.shadow, 2),
        cache_hit_ratio: round(cacheRatio(g), 4),
        sp: spMap.get(g.key) ?? 0,
      }))
      .sort((a, b) => b.cost_usd + b.shadow_usd - (a.cost_usd + a.shadow_usd));

    return withSpOnlyRows(rows, spMap);
  }, dbPath);
}

function breakdown(
  db: Database.Database,
  window: MetricsWindow,
  groupCol: string,
): Omit<BreakdownRow, "sp">[] {
  const rates = allModelRates(db);
  const epochs = rateEpochs(rates);
  const { clause, binds } = windowClause("ts", window);
  return (
    foldRows(
      db,
      `SELECT ${groupCol} AS grp, model, ${sumCols("", epochs)} FROM usage_events ${clause} GROUP BY grp, model, is_local, epoch`,
      binds,
      rates,
    )
      .map((g) => ({
        key: g.key,
        tokens: g.tokens,
        cost_usd: round(g.cost - g.shadow, 2),
        shadow_usd: round(g.shadow, 2),
        cache_hit_ratio: round(cacheRatio(g), 4),
      }))
      // Local groups have cost_usd 0 by construction; rank on total burn so a
      // heavy local model still sorts by its real weight.
      .sort((a, b) => b.cost_usd + b.shadow_usd - (a.cost_usd + a.shadow_usd))
  );
}

function spByGroup(
  db: Database.Database,
  window: MetricsWindow,
  kind: "source" | "tag",
): Map<string, number> {
  if (kind === "source") {
    const { clause, binds } = windowClause("delivered_at", window);
    const rows = db
      .prepare(
        `SELECT source AS k, COALESCE(SUM(points), 0) AS sp FROM work_units ${clause} GROUP BY source`,
      )
      .all(...binds) as { k: string | null; sp: number }[];
    return new Map(
      rows.filter((r) => r.k != null).map((r) => [r.k as string, r.sp]),
    );
  }
  const { clause, binds } = windowClause("w.delivered_at", window);
  const rows = db
    .prepare(
      `SELECT wt.tag AS k, COALESCE(SUM(w.points), 0) AS sp
       FROM work_units w JOIN work_unit_tags wt ON wt.work_unit_id = w.id
       ${clause}
       GROUP BY wt.tag`,
    )
    .all(...binds) as { k: string; sp: number }[];
  return new Map(rows.map((r) => [r.k, r.sp]));
}

// Model SP attribution: shared segment logic in quality.ts — each unit's
// points split across models by token share within its delivery segment.
function spByModelAttributed(
  db: Database.Database,
  window: MetricsWindow,
): Map<string, number> {
  const acc = new Map<string, number>();
  for (const u of unitModelShares(db, window)) {
    for (const [model, share] of u.shares) {
      acc.set(model, (acc.get(model) ?? 0) + u.points * share);
    }
  }
  return acc;
}

/** Total usage_events + work_units rows (page footer / sanity). */
export function totals(dbPath?: string): {
  usage_events: number;
  work_units: number;
} {
  return withStore(
    (db) => ({
      usage_events: countUsageEvents(db),
      work_units: countWorkUnits(db),
    }),
    dbPath,
  );
}

function fromLocalDay(s: string): Date {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(y, m - 1, d);
}
