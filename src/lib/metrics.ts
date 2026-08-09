import type Database from "better-sqlite3";
import {
  allModelRates,
  countUsageEvents,
  countWorkUnits,
  offsetsFor,
  rateEpochs,
  withStore,
  type RateBook,
} from "./store";
import { costFromRates, matchAt, ZERO_RATE } from "./rates";
import { localAgents } from "./config";
import { unitModelShares } from "./quality";

/**
 * Efficiency metrics computed over blackbox's canonical store ONLY.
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

/** Length of the trailing window the ratio lines are averaged over. */
const TRAIL_DAYS = 7;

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

export interface DailyRow {
  date: string;
  tokens: number;
  cost: number;
  sp: number;
  billable: number;
  cached: number;
  tokens_per_sp: number | null;
  cost_per_sp: number | null;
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
function windowClause(col: string, window: MetricsWindow): { clause: string; binds: string[] } {
  if (window === "all") return { clause: "", binds: [] };
  return { clause: `WHERE ${col} >= ?`, binds: [windowCutoffIso(window) as string] };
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
    const needsRate = (r.p_input ?? 0) + (r.p_output ?? 0) + (r.p_cache_read ?? 0) > 0;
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
function effectiveDays(db: Database.Database, window: MetricsWindow, tag: string | null): number {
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
  return typeof window === "number" ? Math.min(Math.max(window, 1), covered) : covered;
}

/**
 * Attributed tokens + cost by model, descending by cost, with sp +
 * cost_per_sp. Model SP attribution: each repo's timeline is partitioned by
 * its deliveries, and each unit's points split across models proportionally
 * to their token contribution in that segment (matched through the shared
 * repo tag). Segments without tagged usage leave points unattributed.
 */
export function byModel(window: MetricsWindow = "all", dbPath?: string): BreakdownRow[] {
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
export function bySource(window: MetricsWindow = "all", dbPath?: string): BreakdownRow[] {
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
function withSpOnlyRows(rows: BreakdownRow[], spMap: Map<string, number>): BreakdownRow[] {
  const seen = new Set(rows.map((r) => r.key));
  for (const [key, sp] of spMap) {
    if (!seen.has(key) && sp > 0) {
      rows.push({ key, tokens: 0, cost_usd: 0, shadow_usd: 0, cache_hit_ratio: 0, sp });
    }
  }
  return rows;
}

/**
 * Attributed tokens + cost by tag (multi-tag: an event counts under EACH of
 * its tags, so the column sum can exceed the fleet total).
 */
export function byTag(window: MetricsWindow = "all", dbPath?: string): BreakdownRow[] {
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
  return foldRows(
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
    .sort((a, b) => b.cost_usd + b.shadow_usd - (a.cost_usd + a.shadow_usd));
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
    return new Map(rows.filter((r) => r.k != null).map((r) => [r.k as string, r.sp]));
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
function spByModelAttributed(db: Database.Database, window: MetricsWindow): Map<string, number> {
  const acc = new Map<string, number>();
  for (const u of unitModelShares(db, window)) {
    for (const [model, share] of u.shares) {
      acc.set(model, (acc.get(model) ?? 0) + u.points * share);
    }
  }
  return acc;
}

/**
 * One row per calendar day across the window (gaps zero-filled): raw
 * tokens/cost/sp plus the billable/cached split. tokens_per_sp / cost_per_sp
 * are computed over a TRAILING 7-day sum (nil when the trailing SP sum is 0).
 */
export function dailySeries(
  window: MetricsWindow = "all",
  tag: string | null = null,
  dbPath?: string,
): DailyRow[] {
  return withStore((db) => {
    const rates = allModelRates(db);
    const epochs = rateEpochs(rates);

    // The trailing-7 ratios need six days of history BEFORE the first day the
    // caller asked for, or rows 0-5 average a 1..6-day window while claiming
    // to be 7-day — a spike at the left edge of every window change. Query
    // wide, then trim back to the requested range. ("all" already fetches
    // everything; its lead days are pre-history and genuinely zero.)
    const lead = TRAIL_DAYS - 1;
    const query: MetricsWindow = typeof window === "number" ? window + lead : window;

    let usage: Group[];
    if (tag == null) {
      const { clause, binds } = windowClause("ts", query);
      usage = foldRows(
        db,
        `SELECT ${dayExpr("ts")} AS grp, model, ${sumCols("", epochs)} FROM usage_events ${clause} GROUP BY grp, model, is_local, epoch`,
        binds,
        rates,
      );
    } else {
      const { clause, binds } = windowClause("e.ts", query);
      usage = foldRows(
        db,
        `SELECT ${dayExpr("e.ts")} AS grp, e.model AS model, ${sumCols("e.", epochs)}
         FROM usage_events e JOIN usage_event_tags t ON t.event_id = e.id
         ${joinWhere(clause, "t.tag = ?")}
         GROUP BY grp, e.model, is_local, epoch`,
        [tag, ...binds],
        rates,
      );
    }
    const usageByDay = new Map(usage.map((g) => [g.key, g]));

    const spByDay = dailySp(db, query, tag);

    const grid = dayRange(query, [...usageByDay.keys(), ...spByDay.keys()]);
    if (grid === null) return [];
    // "all" starts at its first observed day, so pad the lead in explicitly.
    const days = typeof window === "number" ? grid : padLeadingDays(grid, lead);

    const raw = days.map((date) => {
      const u = usageByDay.get(date);
      return {
        date,
        tokens: u?.tokens ?? 0,
        // Unrounded alongside the display value: summing seven 2dp costs put
        // up to $0.035 of pure rounding noise into the trailing-7 $/SP.
        costExact: (u?.cost ?? 0) - (u?.shadow ?? 0),
        cost: round((u?.cost ?? 0) - (u?.shadow ?? 0), 2),
        sp: spByDay.get(date) ?? 0,
        billable: (u?.tokens ?? 0) - (u?.cache_read ?? 0),
        cached: u?.cache_read ?? 0,
      };
    });

    return raw
      .map((row, i) => {
        const trail = raw.slice(Math.max(i - (TRAIL_DAYS - 1), 0), i + 1);
        const tok7 = trail.reduce((s, r) => s + r.tokens, 0);
        const cost7 = trail.reduce((s, r) => s + r.costExact, 0);
        const sp7 = trail.reduce((s, r) => s + r.sp, 0);
        const full = trail.length === TRAIL_DAYS;
        return {
          date: row.date,
          tokens: row.tokens,
          cost: row.cost,
          sp: row.sp,
          billable: row.billable,
          cached: row.cached,
          tokens_per_sp: full && sp7 > 0 ? Math.round(tok7 / sp7) : null,
          cost_per_sp: full && sp7 > 0 ? round(cost7 / sp7, 2) : null,
        };
      })
      .slice(lead);
  }, dbPath);
}

function dailySp(
  db: Database.Database,
  window: MetricsWindow,
  tag: string | null,
): Map<string, number> {
  if (tag == null) {
    const { clause, binds } = windowClause("delivered_at", window);
    const rows = db
      .prepare(
        `SELECT ${dayExpr("delivered_at")} AS d, COALESCE(SUM(points), 0) AS sp
         FROM work_units ${joinWhere(clause, "delivered_at IS NOT NULL")} GROUP BY 1`,
      )
      .all(...binds) as { d: string; sp: number }[];
    return new Map(rows.map((r) => [r.d, r.sp]));
  }
  const { clause, binds } = windowClause("w.delivered_at", window);
  const rows = db
    .prepare(
      `SELECT ${dayExpr("w.delivered_at")} AS d, COALESCE(SUM(w.points), 0) AS sp
       FROM work_units w JOIN work_unit_tags wt ON wt.work_unit_id = w.id
       ${joinWhere(clause, "wt.tag = ? AND w.delivered_at IS NOT NULL")}
       GROUP BY 1`,
    )
    .all(tag, ...binds) as { d: string; sp: number }[];
  return new Map(rows.map((r) => [r.d, r.sp]));
}

/**
 * The LOCAL calendar days a series spans. Numeric windows end today and run
 * back `window` days — the same boundary `windowClause` cuts at, so the SQL
 * result and the day grid cover exactly the same range. Iteration walks
 * calendar days (`setDate`), which is DST-safe.
 */
function dayRange(window: MetricsWindow, observed: string[]): string[] | null {
  let start: Date;
  let end: Date;
  if (typeof window === "number") {
    end = localMidnight(0);
    start = localMidnight(window - 1);
  } else {
    const days = observed.filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
    if (days.length === 0) return null;
    // Observed keys are already LOCAL day strings (dayExpr), so parse them
    // as local dates rather than through Date.parse's UTC interpretation.
    start = fromLocalDay(days[0]);
    end = fromLocalDay(days[days.length - 1]);
  }
  const out: string[] = [];
  for (const d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
    out.push(localDay(d));
  }
  return out;
}

function fromLocalDay(s: string): Date {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(y, m - 1, d);
}

/** Prepend `n` calendar days before the grid's first day (all-zero history). */
function padLeadingDays(days: string[], n: number): string[] {
  if (days.length === 0) return days;
  const head: string[] = [];
  const d = fromLocalDay(days[0]);
  for (let i = 0; i < n; i++) {
    d.setDate(d.getDate() - 1);
    head.unshift(localDay(d));
  }
  return [...head, ...days];
}

export interface ModeSplitRow {
  date: string;
  /** mode tag → REAL spend that day. */
  costs: Record<string, number>;
}

/** The mode tags a session runs under, in display order. */
export const MODE_SPLIT_TAGS = ["interactive", "oversight", "skeleton-crew", "push"] as const;

/**
 * Daily REAL spend split by mode tag — how the work was driven, not what it
 * touched.
 *
 * The cost spike that prompted this audit was pipeline fan-out (crew sessions
 * going 9.8/day → 94.6/day). Nothing on the dashboard showed that directly:
 * per-tag totals mix repos with modes, and the daily bars are one colour. A
 * mode split makes "I started running more pipelines" and "my sessions got
 * more expensive" two visibly different shapes.
 *
 * Tags overlap (a crew session is tagged both `skeleton-crew` and its repo),
 * but the four mode tags here are mutually exclusive in practice — an event
 * carrying none of them is omitted rather than guessed at.
 */
export function modeSplitSeries(
  window: MetricsWindow = "all",
  dbPath?: string,
): ModeSplitRow[] {
  return withStore((db) => {
    const rates = allModelRates(db);
    const epochs = rateEpochs(rates);
    const { clause, binds } = windowClause("e.ts", window);
    const list = MODE_SPLIT_TAGS.map((t) => `'${t}'`).join(", ");

    const groups = foldRows(
      db,
      `SELECT ${dayExpr("e.ts")} || '|' || t.tag AS grp, e.model AS model, ${sumCols("e.", epochs)}
       FROM usage_events e JOIN usage_event_tags t ON t.event_id = e.id
       ${joinWhere(clause, `t.tag IN (${list})`)}
       GROUP BY grp, e.model, is_local, epoch`,
      binds,
      rates,
    );

    const byDay = new Map<string, Record<string, number>>();
    for (const g of groups) {
      const [date, tag] = g.key.split("|");
      if (!date || !tag) continue;
      const row = byDay.get(date) ?? {};
      row[tag] = round((row[tag] ?? 0) + g.cost - g.shadow, 2);
      byDay.set(date, row);
    }

    const days = dayRange(window, [...byDay.keys()]);
    if (days === null) return [];
    return days.map((date) => ({ date, costs: byDay.get(date) ?? {} }));
  }, dbPath);
}

/**
 * A silence this long in BILLABLE usage marks a break in telemetry coverage
 * rather than a quiet patch of work. Any value from 4 to 38 days picks out
 * the same boundary on the live store — there is exactly one gap over three
 * days in its entire billable history — so the metric is not sensitive to the
 * exact number.
 */
const ERA_GAP_DAYS = 7;

/**
 * The first LOCAL day of the current unbroken run of billable usage, or null
 * if nothing billable was ever recorded.
 *
 * "All time" is a trap when story points reach further back than token
 * telemetry does. The git scanner backfills work_units from repo history, so
 * an all-time efficiency ratio can span a stretch where the denominator (SP)
 * exists and the numerator (spend) does not — measured here as 4,933 SP
 * delivered against ~zero billable tokens, understating all-time $/SP by 33%.
 *
 * Note this deliberately does NOT return the earliest billable event: that was
 * a single stray day five weeks before real usage began, and anchoring to it
 * would have left the same dead stretch the clamp exists to remove. Local
 * agents are excluded throughout — their usage is real work but costs nothing,
 * so it cannot mark the start of a spending era.
 */
export function billableEraStart(dbPath?: string): string | null {
  return withStore((db) => {
    const days = (
      db
        .prepare(
          `SELECT DISTINCT ${dayExpr("ts")} AS day FROM usage_events
           WHERE agent NOT IN ${localAgentsSql()} AND ts IS NOT NULL
           ORDER BY day`,
        )
        .all() as { day: string }[]
    ).map((r) => r.day);
    if (days.length === 0) return null;

    // Walk back from the most recent day; the era starts after the last gap.
    let start = days[days.length - 1];
    for (let i = days.length - 1; i > 0; i--) {
      const gap =
        (fromLocalDay(days[i]).getTime() - fromLocalDay(days[i - 1]).getTime()) / 86_400_000;
      if (gap >= ERA_GAP_DAYS) break;
      start = days[i - 1];
    }
    return start;
  }, dbPath);
}

/** Whole LOCAL days from `day` through today, inclusive (>= 1). */
export function daysSinceLocalDay(day: string): number {
  const diff = (localMidnight(0).getTime() - fromLocalDay(day).getTime()) / 86_400_000;
  return Math.max(Math.round(diff) + 1, 1);
}

export interface CacheEconomics {
  /** Spend on 5-minute-TTL cache writes. */
  write_5m_usd: number;
  /** Spend on 1-hour-TTL cache writes (billed ~1.6x the 5m rate). */
  write_1h_usd: number;
  /** Spend on cache reads. */
  read_usd: number;
  /** What those reads WOULD have cost as fresh input, minus what they did. */
  saved_usd: number;
}

/**
 * Where cache money goes, and what it buys. Cache reads dominate this fleet's
 * token counts, so the interesting question is not "how big is the cache" (the
 * hit ratio is ~99% by construction and never moves) but whether the WRITES —
 * especially the 1-hour ones at ~1.6x — are paying for themselves. Session
 * churn shows up here as write spend climbing against flat savings.
 */
export function cacheEconomics(
  window: MetricsWindow = "all",
  tag: string | null = null,
  dbPath?: string,
): CacheEconomics {
  return withStore((db) => {
    const rates = allModelRates(db);
    const epochs = rateEpochs(rates);
    // Same alias-parameterized shape as sumCols, so the tagged and untagged
    // queries share one definition of the columns.
    const cols = (a: string) => `
      ${a}model AS model,
      ${epochCol(epochs, a)} AS epoch,
      SUM(COALESCE(${a}cache_read_tokens, 0)) AS reads,
      SUM(COALESCE(${a}cache_write_tokens, 0)) AS writes,
      SUM(COALESCE(${a}cache_write_1h_tokens, 0)) AS writes1h`;
    const priced = (a: string) =>
      `${a}agent NOT IN ${localAgentsSql()} AND COALESCE(${a}cost_usd_reported, 0) = 0`;

    let rows: { model: string | null; epoch: string; reads: number; writes: number; writes1h: number }[];
    if (tag == null) {
      const { clause, binds } = windowClause("ts", window);
      rows = db
        .prepare(
          `SELECT ${cols("")} FROM usage_events
           ${joinWhere(clause, priced(""))}
           GROUP BY model, epoch`,
        )
        .all(...binds) as typeof rows;
    } else {
      const { clause, binds } = windowClause("e.ts", window);
      rows = db
        .prepare(
          `SELECT ${cols("e.")}
           FROM usage_events e JOIN usage_event_tags t ON t.event_id = e.id
           ${joinWhere(clause, `t.tag = ? AND ${priced("e.")}`)}
           GROUP BY model, epoch`,
        )
        .all(tag, ...binds) as typeof rows;
    }

    let w5 = 0;
    let w1 = 0;
    let read = 0;
    let asInput = 0;
    for (const r of rows) {
      const rate = matchAt(rates, r.model ?? "", r.epoch ?? "1970-01-01");
      const total = r.writes ?? 0;
      const hot = Math.min(r.writes1h ?? 0, total);
      w5 += ((total - hot) * (rate.cache_write_per_m ?? 0)) / 1e6;
      w1 += (hot * (rate.cache_write_1h_per_m || (rate.cache_write_per_m ?? 0))) / 1e6;
      read += ((r.reads ?? 0) * (rate.cache_read_per_m ?? 0)) / 1e6;
      asInput += ((r.reads ?? 0) * (rate.input_per_m ?? 0)) / 1e6;
    }
    return {
      write_5m_usd: round(w5, 2),
      write_1h_usd: round(w1, 2),
      read_usd: round(read, 2),
      saved_usd: round(asInput - read, 2),
    };
  }, dbPath);
}

/**
 * REAL (list-priced) spend per agent — the denominator side of subscription
 * leverage: effective $/M is fee ÷ usage, so each flat-fee agent needs its
 * own list total to scale against.
 */
export function spendByAgent(window: MetricsWindow = "all", dbPath?: string): Map<string, number> {
  return withStore((db) => {
    const rows = breakdown(db, window, "agent");
    return new Map(rows.map((r) => [r.key, r.cost_usd]));
  }, dbPath);
}

/** Distinct tags present in usage_event_tags, sorted (for the tag filter). */
export function distinctTags(dbPath?: string): string[] {
  return withStore(
    (db) =>
      (db.prepare("SELECT DISTINCT tag FROM usage_event_tags ORDER BY tag").all() as {
        tag: string;
      }[]).map((r) => r.tag),
    dbPath,
  );
}

export interface CoverageRow {
  source: string;
  last_scan_at: string | null;
  items: number;
}

/** Per-adapter coverage: last-scan time + tracked item count. */
export function coverage(dbPath?: string): CoverageRow[] {
  return withStore((db) => {
    const sources: [string, "cursors" | number][] = [
      ["claude", "cursors"],
      ["codex", "cursors"],
      ["litellm", "cursors"],
      ["lmstudio", "cursors"],
      ["git", "cursors"],
      ["agent-events", "cursors"],
    ];
    return sources.map(([source, kind]) => {
      const offsets = offsetsFor(db, source);
      const lastScan = offsets.get("last_scan_at") ?? null;
      let items: number;
      if (kind === "cursors") {
        offsets.delete("last_scan_at");
        offsets.delete("last_event_id");
        // `behavior:<path>` cursors share this namespace but track the SAME
        // files as the usage cursors — counting both inflated claude/codex
        // ~90% while leaving lmstudio/litellm (no behavior pass) untouched,
        // so the row wasn't comparable across sources.
        items = [...offsets.keys()].filter((k) => !k.startsWith("behavior:")).length;
      } else {
        items = kind;
      }
      return { source, last_scan_at: lastScan, items };
    });
  }, dbPath);
}

/** Total usage_events + work_units rows (page footer / sanity). */
export function totals(dbPath?: string): { usage_events: number; work_units: number } {
  return withStore(
    (db) => ({ usage_events: countUsageEvents(db), work_units: countWorkUnits(db) }),
    dbPath,
  );
}

// -------------------------------------------------------------------
// Burn state for the Ledger icon
// -------------------------------------------------------------------

export type BurnState = "nominal" | "improving" | "elevated" | "no_data";

const BURN_WINDOW_MS = 7 * 86_400_000;

/**
 * Fleet burn state for the Ledger mark: the measured tokens-per-SP trend,
 * last 7 days against the prior 7. `improving` and `elevated` need a real
 * ratio on both sides (deliveries and tokens in each window); anything
 * without enough signal stays `nominal`, and a week with no telemetry at
 * all is `no_data`. There is no budget feature, so `over_budget` is never
 * emitted from data — the icon supports it for the day one exists.
 */
export function burnState(dbPath?: string): BurnState {
  return withStore((db) => {
    const now = Date.now();
    const cut = (ms: number) => new Date(now - ms).toISOString();
    const tokens = (from: string, to: string): number =>
      (
        db
          .prepare(
            `SELECT COALESCE(SUM(input_tokens + output_tokens + cache_read_tokens +
                    cache_write_tokens + reasoning_tokens), 0) AS v
             FROM usage_events WHERE ts >= ? AND ts < ?`,
          )
          .get(from, to) as { v: number }
      ).v;
    const sp = (from: string, to: string): number =>
      (
        db
          .prepare(
            `SELECT COALESCE(SUM(points), 0) AS v
             FROM work_units WHERE delivered_at >= ? AND delivered_at < ? AND points > 0`,
          )
          .get(from, to) as { v: number }
      ).v;

    const nowIso = new Date(now).toISOString();
    const weekAgo = cut(BURN_WINDOW_MS);
    const twoWeeksAgo = cut(2 * BURN_WINDOW_MS);

    const curTok = tokens(weekAgo, nowIso);
    if (curTok === 0) return "no_data";
    const prevTok = tokens(twoWeeksAgo, weekAgo);
    const curSp = sp(weekAgo, nowIso);
    const prevSp = sp(twoWeeksAgo, weekAgo);
    if (curSp === 0 || prevSp === 0 || prevTok === 0) return "nominal";

    const ratio = curTok / curSp / (prevTok / prevSp);
    if (ratio <= 0.85) return "improving";
    if (ratio >= 1.15) return "elevated";
    return "nominal";
  }, dbPath);
}
