import type Database from "better-sqlite3";
import { allModelRates, countUsageEvents, countWorkUnits, offsetsFor, withStore } from "./store";
import { costFromRates, match, type Rate } from "./rates";
import { localAgents } from "./config";
import { unitModelShares } from "./quality";

/**
 * Efficiency metrics computed over blackbox's canonical store ONLY.
 *
 * The headline lens is waste-inclusive: `tokens_total` counts every tag's
 * tokens, divided by story points delivered in the window. Cost honors
 * per-row `cost_usd_reported` when present (push/litellm sources) and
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
  cost_usd: number;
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

function windowClause(col: string, window: MetricsWindow): { clause: string; binds: string[] } {
  if (window === "all") return { clause: "", binds: [] };
  const cutoff = new Date(Date.now() - window * 86_400_000).toISOString();
  return { clause: `WHERE ${col} >= ?`, binds: [cutoff] };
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

// Column expression (parameterized by table alias) shared by every aggregate.
function sumCols(a: string): string {
  return `
    SUM(CASE WHEN ${a}cost_usd_reported IS NULL THEN ${a}input_tokens ELSE 0 END) AS p_input,
    SUM(CASE WHEN ${a}cost_usd_reported IS NULL THEN ${a}output_tokens ELSE 0 END) AS p_output,
    SUM(CASE WHEN ${a}cost_usd_reported IS NULL THEN ${a}cache_read_tokens ELSE 0 END) AS p_cache_read,
    SUM(CASE WHEN ${a}cost_usd_reported IS NULL THEN ${a}cache_write_tokens ELSE 0 END) AS p_cache_write,
    SUM(CASE WHEN ${a}cost_usd_reported IS NULL THEN ${a}reasoning_tokens ELSE 0 END) AS p_reasoning,
    COALESCE(SUM(${a}cost_usd_reported), 0) AS reported,
    SUM(${a}input_tokens + ${a}output_tokens + ${a}cache_read_tokens + ${a}cache_write_tokens + ${a}reasoning_tokens) AS tokens_all,
    SUM(${a}input_tokens) AS input_all,
    SUM(${a}cache_read_tokens) AS cache_read_all,
    (${a}agent IN ${localAgentsSql()}) AS is_local
  `;
}

interface AggRow {
  grp: string | null;
  model: string | null;
  is_local: number | null;
  p_input: number | null;
  p_output: number | null;
  p_cache_read: number | null;
  p_cache_write: number | null;
  p_reasoning: number | null;
  reported: number | null;
  tokens_all: number | null;
  input_all: number | null;
  cache_read_all: number | null;
}

function foldRows(
  db: Database.Database,
  sql: string,
  binds: unknown[],
  rates: Map<string, Rate>,
): Group[] {
  const rows = db.prepare(sql).all(...binds) as AggRow[];
  const acc = new Map<string, Group>();
  for (const r of rows) {
    const priced = costFromRates(match(rates, r.model ?? ""), {
      input_tokens: r.p_input ?? 0,
      output_tokens: r.p_output ?? 0,
      cache_read_tokens: r.p_cache_read ?? 0,
      cache_write_tokens: r.p_cache_write ?? 0,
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
    const rates = allModelRates(db) as Map<string, Rate>;

    let groups: Group[];
    if (tag == null) {
      const { clause, binds } = windowClause("ts", window);
      groups = foldRows(
        db,
        `SELECT 'all' AS grp, model, ${sumCols("")} FROM usage_events ${clause} GROUP BY grp, model, is_local`,
        binds,
        rates,
      );
    } else {
      const { clause, binds } = windowClause("e.ts", window);
      groups = foldRows(
        db,
        `SELECT 'all' AS grp, e.model AS model, ${sumCols("e.")}
         FROM usage_events e JOIN usage_event_tags t ON t.event_id = e.id
         ${joinWhere(clause, "t.tag = ?")}
         GROUP BY grp, e.model, is_local`,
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
  if (tag == null) {
    const { clause, binds } = windowClause("delivered_at", window);
    const row = db
      .prepare(
        `SELECT COALESCE(SUM(points), 0) AS sp, COUNT(DISTINCT substr(delivered_at, 1, 10)) AS days
         FROM work_units ${clause}`,
      )
      .get(...binds) as { sp: number; days: number };
    return { sp: row.sp, deliveredDays: row.days ?? 0 };
  }
  const { clause, binds } = windowClause("w.delivered_at", window);
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(w.points), 0) AS sp, COUNT(DISTINCT substr(w.delivered_at, 1, 10)) AS days
       FROM work_units w JOIN work_unit_tags wt ON wt.work_unit_id = w.id
       ${joinWhere(clause, "wt.tag = ?")}`,
    )
    .get(tag, ...binds) as { sp: number; days: number };
  return { sp: row.sp, deliveredDays: row.days ?? 0 };
}

function effectiveDays(db: Database.Database, window: MetricsWindow, tag: string | null): number {
  if (typeof window === "number") return Math.max(window, 1);
  const row = (
    tag == null
      ? db.prepare("SELECT MIN(delivered_at) AS lo, MAX(delivered_at) AS hi FROM work_units").get()
      : db
          .prepare(
            `SELECT MIN(w.delivered_at) AS lo, MAX(w.delivered_at) AS hi
             FROM work_units w JOIN work_unit_tags wt ON wt.work_unit_id = w.id
             WHERE wt.tag = ?`,
          )
          .get(tag)
  ) as { lo: string | null; hi: string | null };
  if (!row.lo || !row.hi) return 1;
  const days = Math.floor((Date.parse(row.hi) - Date.parse(row.lo)) / 86_400_000) + 1;
  return Math.max(days, 1);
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
      rows.push({ key, tokens: 0, cost_usd: 0, cache_hit_ratio: 0, sp });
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
    const rates = allModelRates(db) as Map<string, Rate>;
    const { clause, binds } = windowClause("e.ts", window);
    const spMap = spByGroup(db, window, "tag");

    const rows = foldRows(
      db,
      `SELECT t.tag AS grp, e.model AS model, ${sumCols("e.")}
       FROM usage_events e JOIN usage_event_tags t ON t.event_id = e.id
       ${clause}
       GROUP BY grp, e.model, is_local`,
      binds,
      rates,
    )
      .map((g) => ({
        key: g.key,
        tokens: g.tokens,
        cost_usd: round(g.cost, 2),
        cache_hit_ratio: round(cacheRatio(g), 4),
        sp: spMap.get(g.key) ?? 0,
      }))
      .sort((a, b) => b.cost_usd - a.cost_usd);

    return withSpOnlyRows(rows, spMap);
  }, dbPath);
}

function breakdown(
  db: Database.Database,
  window: MetricsWindow,
  groupCol: string,
): Omit<BreakdownRow, "sp">[] {
  const rates = allModelRates(db) as Map<string, Rate>;
  const { clause, binds } = windowClause("ts", window);
  return foldRows(
    db,
    `SELECT ${groupCol} AS grp, model, ${sumCols("")} FROM usage_events ${clause} GROUP BY grp, model, is_local`,
    binds,
    rates,
  )
    .map((g) => ({
      key: g.key,
      tokens: g.tokens,
      cost_usd: round(g.cost, 2),
      cache_hit_ratio: round(cacheRatio(g), 4),
    }))
    .sort((a, b) => b.cost_usd - a.cost_usd);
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
    const rates = allModelRates(db) as Map<string, Rate>;

    let usage: Group[];
    if (tag == null) {
      const { clause, binds } = windowClause("ts", window);
      usage = foldRows(
        db,
        `SELECT substr(ts, 1, 10) AS grp, model, ${sumCols("")} FROM usage_events ${clause} GROUP BY grp, model, is_local`,
        binds,
        rates,
      );
    } else {
      const { clause, binds } = windowClause("e.ts", window);
      usage = foldRows(
        db,
        `SELECT substr(e.ts, 1, 10) AS grp, e.model AS model, ${sumCols("e.")}
         FROM usage_events e JOIN usage_event_tags t ON t.event_id = e.id
         ${joinWhere(clause, "t.tag = ?")}
         GROUP BY grp, e.model, is_local`,
        [tag, ...binds],
        rates,
      );
    }
    const usageByDay = new Map(usage.map((g) => [g.key, g]));

    const spByDay = dailySp(db, window, tag);

    const days = dayRange(window, [...usageByDay.keys(), ...spByDay.keys()]);
    if (days === null) return [];

    const raw = days.map((date) => {
      const u = usageByDay.get(date);
      return {
        date,
        tokens: u?.tokens ?? 0,
        cost: round((u?.cost ?? 0) - (u?.shadow ?? 0), 2),
        sp: spByDay.get(date) ?? 0,
        billable: (u?.tokens ?? 0) - (u?.cache_read ?? 0),
        cached: u?.cache_read ?? 0,
      };
    });

    return raw.map((row, i) => {
      const trail = raw.slice(Math.max(i - 6, 0), i + 1);
      const tok7 = trail.reduce((s, r) => s + r.tokens, 0);
      const cost7 = trail.reduce((s, r) => s + r.cost, 0);
      const sp7 = trail.reduce((s, r) => s + r.sp, 0);
      return {
        ...row,
        tokens_per_sp: sp7 > 0 ? Math.round(tok7 / sp7) : null,
        cost_per_sp: sp7 > 0 ? round(cost7 / sp7, 2) : null,
      };
    });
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
        `SELECT substr(delivered_at, 1, 10) AS d, COALESCE(SUM(points), 0) AS sp
         FROM work_units ${joinWhere(clause, "delivered_at IS NOT NULL")} GROUP BY 1`,
      )
      .all(...binds) as { d: string; sp: number }[];
    return new Map(rows.map((r) => [r.d, r.sp]));
  }
  const { clause, binds } = windowClause("w.delivered_at", window);
  const rows = db
    .prepare(
      `SELECT substr(w.delivered_at, 1, 10) AS d, COALESCE(SUM(w.points), 0) AS sp
       FROM work_units w JOIN work_unit_tags wt ON wt.work_unit_id = w.id
       ${joinWhere(clause, "wt.tag = ? AND w.delivered_at IS NOT NULL")}
       GROUP BY 1`,
    )
    .all(tag, ...binds) as { d: string; sp: number }[];
  return new Map(rows.map((r) => [r.d, r.sp]));
}

function dayRange(window: MetricsWindow, observed: string[]): string[] | null {
  const dayMs = 86_400_000;
  let start: number;
  let end: number;
  if (typeof window === "number") {
    end = Date.parse(new Date().toISOString().slice(0, 10));
    start = end - (window - 1) * dayMs;
  } else {
    if (observed.length === 0) return null;
    const times = observed.map((d) => Date.parse(d)).filter((t) => !Number.isNaN(t));
    if (times.length === 0) return null;
    start = Math.min(...times);
    end = Math.max(...times);
  }
  const out: string[] = [];
  for (let t = start; t <= end; t += dayMs) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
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
    ];
    return sources.map(([source, kind]) => {
      const offsets = offsetsFor(db, source);
      const lastScan = offsets.get("last_scan_at") ?? null;
      let items: number;
      if (kind === "cursors") {
        offsets.delete("last_scan_at");
        offsets.delete("last_event_id");
        items = offsets.size;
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
