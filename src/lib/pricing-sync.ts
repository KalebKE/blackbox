import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import { paths } from "./config";
import { matchAt, type Rate } from "./rates";
import { allModelRates, upsertModelRate, type ModelRate, type RateBook } from "./store";

/**
 * Live pricing sync against LiteLLM's community pricing DB — the same file
 * ccusage prices from, and the only machine-readable source that tracks every
 * vendor blackbox ingests.
 *
 * WHY THIS EXISTS: `data/pricing.yaml` is hand-maintained and keyed by model
 * FAMILY (`opus`, `gpt-5`). Any model without an exact key silently resolves
 * down the ladder in rates.ts — family, then longest prefix, then a blanket
 * `gpt-5` fallback for anything hosted-looking. That is not a loud failure; it
 * is a plausible wrong number. Observed in the wild: `claude-fable-5` priced
 * at the gpt-5 fallback (8x under), `gpt-5.6-sol` prefix-matched to `gpt-5`
 * (3.8x under). Both have exact entries upstream.
 *
 * Design constraints:
 *  - A failed or unchanged (304) fetch is a NO-OP. Never clobber rates on a
 *    bad network day — stale-but-known beats zeroed.
 *  - Writes are DATED. A new rate appends a `(model, effective_date)` row, so
 *    history keeps the price that was actually in force. See `matchAt`.
 *  - The unpriced report is the headline output, not the drift diff: a model
 *    resolving via fallback is a bigger error than one that drifted 5%.
 */

const DB_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";

const PER_M = 1_000_000;

interface DbEntry {
  input_cost_per_token?: number;
  output_cost_per_token?: number;
  cache_read_input_token_cost?: number;
  cache_creation_input_token_cost?: number;
  cache_creation_input_token_cost_above_1hr?: number;
  litellm_provider?: string;
  /** Which feed this entry came from; applied rows carry it as `source`. */
  _origin?: "litellm" | "openrouter";
}

export type PriceDb = Record<string, DbEntry>;

export interface RateDrift {
  model: string;
  /** Upstream key the model resolved to. */
  key: string;
  /** Feed the live rate came from ("litellm" unless a fallback filled it). */
  origin: string;
  current: Rate;
  live: Rate;
  /** live/current on the WORST-drifting dimension — a quick "how wrong". */
  ratio: number;
  /** Which dimensions actually moved; without this a 1h-only change reads as a no-op. */
  dims: string[];
}

export interface Unpriced {
  model: string;
  /** How the current ladder resolves it: which key it borrowed. */
  resolvedVia: "fallback" | "prefix" | "family" | "none";
  /** Upstream key that WOULD price it exactly, if one exists. */
  liveKey: string | null;
}

export interface SyncReport {
  fetched: boolean;
  /** Set when the fetch was skipped or failed; rates were left untouched. */
  reason?: string;
  drift: RateDrift[];
  unpriced: Unpriced[];
  applied: number;
}

// -------------------------------------------------------------------
// Fetch (ETag-cached)
// -------------------------------------------------------------------

function cachePath(): string {
  return paths.pricingCacheFile();
}

function etagPath(): string {
  return `${cachePath()}.etag`;
}

function readCache(): PriceDb | null {
  try {
    return JSON.parse(fs.readFileSync(cachePath(), "utf8")) as PriceDb;
  } catch {
    return null;
  }
}

/**
 * Fetch the upstream DB, using If-None-Match so a daily cron is cheap and
 * polite. Returns the cached copy on 304 and on any failure — callers must
 * treat `fetched: false` as "do not write".
 */
export async function fetchPriceDb(
  url = DB_URL,
): Promise<{ db: PriceDb | null; fetched: boolean; reason?: string }> {
  const cached = readCache();
  let etag: string | null = null;
  try {
    etag = fs.readFileSync(etagPath(), "utf8").trim();
  } catch {
    etag = null;
  }

  let res: Response;
  try {
    res = await fetch(url, {
      headers: etag && cached ? { "If-None-Match": etag } : {},
    });
  } catch (e) {
    return { db: cached, fetched: false, reason: `fetch failed: ${String(e)}` };
  }

  if (res.status === 304 && cached) {
    return { db: cached, fetched: true, reason: "unchanged upstream (304)" };
  }
  if (!res.ok) {
    return { db: cached, fetched: false, reason: `upstream returned ${res.status}` };
  }

  let body: PriceDb;
  try {
    body = (await res.json()) as PriceDb;
  } catch (e) {
    return { db: cached, fetched: false, reason: `bad JSON upstream: ${String(e)}` };
  }
  if (typeof body !== "object" || body === null || Object.keys(body).length < 100) {
    // A truncated or restructured upstream file would otherwise zero out every
    // rate. Refuse rather than trust it.
    return { db: cached, fetched: false, reason: "upstream payload looks truncated" };
  }

  try {
    fs.mkdirSync(path.dirname(cachePath()), { recursive: true });
    fs.writeFileSync(cachePath(), JSON.stringify(body));
    const tag = res.headers.get("etag");
    if (tag) fs.writeFileSync(etagPath(), tag);
  } catch {
    // Cache write is best-effort; the sync itself can still proceed.
  }
  return { db: body, fetched: true };
}

// -------------------------------------------------------------------
// Model ID → upstream key
// -------------------------------------------------------------------

/**
 * Candidate upstream keys for one of our model IDs, best first.
 *
 * Our IDs come off transcripts and carry harness decoration the upstream DB
 * does not use — notably Claude Code's context-window suffix
 * (`claude-opus-5[1m]`). Bedrock/Vertex mirrors (`us.anthropic.…`) are tried
 * last: they are the same price but regionally duplicated, so an exact or
 * vendor-prefixed hit is always preferred.
 */
export function candidateKeys(model: string): string[] {
  const bare = model
    .replace(/\[[^\]]*\]$/, "") // claude-opus-5[1m] → claude-opus-5
    .trim();
  const out = [model, bare];
  // strip a trailing -YYYYMMDD or -YYYY-MM-DD date stamp
  const undated = bare.replace(/-\d{4}-?\d{2}-?\d{2}$/, "");
  if (undated !== bare) out.push(undated);
  for (const stem of [bare, undated]) {
    out.push(`anthropic/${stem}`, `openai/${stem}`, `anthropic.${stem}`, `us.anthropic.${stem}`);
  }
  return [...new Set(out)];
}

/**
 * Providers that RESELL other houses' models (routers, clouds, aggregators).
 * A first-party entry (zai/, moonshot/, gemini/, deepseek/...) is preferred
 * over these; when only resellers carry a model, the cheapest one is used —
 * the same "cheapest serious host" anchor the yaml's local shadow rates use.
 * This is a routing heuristic over upstream key shapes, not pricing data.
 */
const RESELLERS = new Set([
  "openrouter", "cloudflare", "azure", "azure_ai", "bedrock", "bedrock_converse",
  "vertex_ai", "vertex_ai-language-models", "deepinfra", "novita", "fireworks_ai",
  "together_ai", "github_copilot", "sagemaker", "replicate", "gmi", "libertai",
  "groq", "baseten", "nscale", "hyperbolic", "lambda_ai", "nebius", "cerebras",
  "sambanova", "featherless_ai", "openrouter_free",
]);

function priced(e: DbEntry | undefined): e is DbEntry & { input_cost_per_token: number } {
  return !!e && typeof e.input_cost_per_token === "number";
}

/**
 * Last rung of the live lookup: scan for `<any prefix>/<stem>` keys.
 * candidateKeys covers the bare id and the anthropic/openai spellings; every
 * OTHER house publishes under its own prefix (zai/glm-4.7, moonshot/kimi-k2.6,
 * gemini/gemini-2.5-flash), which used to read as "not upstream either" and
 * silently price real metered traffic at $0. First-party beats resellers;
 * reseller-only resolves to the cheapest offer rather than nothing.
 */
function suffixScan(db: PriceDb, stems: string[]): { key: string; e: DbEntry } | null {
  for (const stem of stems) {
    const tail = "/" + stem;
    const matches = Object.entries(db).filter(([k, e]) => k.endsWith(tail) && priced(e));
    if (matches.length === 0) continue;
    const firstParty = matches.filter(([, e]) => e.litellm_provider && !RESELLERS.has(e.litellm_provider));
    const pool = firstParty.length > 0 ? firstParty : matches;
    const cost = (e: DbEntry) => (e.input_cost_per_token ?? 0) + (e.output_cost_per_token ?? 0);
    pool.sort(([ka, a], [kb, b]) => cost(a) - cost(b) || ka.length - kb.length || ka.localeCompare(kb));
    const [key, e] = pool[0];
    return { key, e };
  }
  return null;
}

export function lookupLive(db: PriceDb, model: string): { key: string; rate: Rate } | null {
  const keys = candidateKeys(model);
  let hit: { key: string; e: DbEntry } | null = null;
  for (const k of keys) {
    const e = db[k];
    if (priced(e)) {
      hit = { key: k, e };
      break;
    }
  }
  // Stems for the suffix scan: the bare and undated spellings only — the
  // provider-prefixed and dotted candidate forms are key GUESSES, not ids.
  if (hit === null) {
    const stems = keys.filter((k) => !k.includes("/") && !/^(us\.)?anthropic\./.test(k));
    hit = suffixScan(db, stems);
  }
  if (hit === null) return null;
  {
    const { key: k, e } = hit;
    const input = e.input_cost_per_token ?? 0; // both paths guarantee priced(e)
    return {
      key: k,
      rate: {
        input_per_m: tidy(input * PER_M),
        output_per_m: tidy((e.output_cost_per_token ?? 0) * PER_M),
        cache_read_per_m: tidy((e.cache_read_input_token_cost ?? 0) * PER_M),
        cache_write_per_m: tidy(
          (e.cache_creation_input_token_cost ?? input) * PER_M,
        ),
        cache_write_1h_per_m:
          e.cache_creation_input_token_cost_above_1hr != null
            ? tidy(e.cache_creation_input_token_cost_above_1hr * PER_M)
            : null,
      },
    };
  }
}

// -------------------------------------------------------------------
// OpenRouter fallback feed
// -------------------------------------------------------------------

/**
 * Second dynamic feed: OpenRouter's public models API (no auth). Exists
 * because prices CHANGE and the LiteLLM file lags — kimi-k3 sat at $0 for a
 * month because upstream hadn't merged it while OpenRouter had the official
 * $3/$15 the whole time. Only ever consulted as the LAST rung: the merge in
 * runSync spreads litellm over it, so an OpenRouter rate survives only for
 * keys litellm does not carry at all.
 */
const OPENROUTER_URL = "https://openrouter.ai/api/v1/models";

interface OpenRouterModel {
  id: string;
  pricing?: Record<string, string | number | null | undefined>;
}

/**
 * Convert OpenRouter's shape to PriceDb. Skips deprecations ("~" ids),
 * billing variants (":free" / ":batch" — the cheapest-offer sort in
 * suffixScan would otherwise happily price real traffic at a free tier),
 * and zero-priced rows. `litellm_provider` becomes the vendor prefix, so
 * first-party preference keeps working across the merged db.
 */
export function convertOpenRouter(payload: { data?: OpenRouterModel[] }): PriceDb {
  const out: PriceDb = {};
  for (const m of payload.data ?? []) {
    if (!m?.id || m.id.startsWith("~") || m.id.includes(":")) continue;
    const p = m.pricing ?? {};
    const num = (v: unknown): number | undefined => {
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? n : undefined;
    };
    const input = num(p.prompt);
    const output = num(p.completion);
    if (input === undefined && output === undefined) continue;
    out[m.id] = {
      input_cost_per_token: input ?? 0,
      output_cost_per_token: output ?? 0,
      cache_read_input_token_cost: num(p.input_cache_read),
      cache_creation_input_token_cost: num(p.input_cache_write),
      litellm_provider: m.id.split("/")[0],
      _origin: "openrouter",
    };
  }
  return out;
}

export async function fetchOpenRouterDb(
  url = OPENROUTER_URL,
): Promise<{ db: PriceDb | null; fetched: boolean; reason?: string }> {
  const orCache = paths.openrouterCacheFile();
  let cached: PriceDb | null = null;
  try {
    cached = JSON.parse(fs.readFileSync(orCache, "utf8")) as PriceDb;
  } catch {
    cached = null;
  }
  let etag: string | null = null;
  try {
    etag = fs.readFileSync(orCache + ".etag", "utf8").trim();
  } catch {
    etag = null;
  }

  let res: Response;
  try {
    res = await fetch(url, { headers: etag && cached ? { "If-None-Match": etag } : {} });
  } catch (e) {
    return { db: cached, fetched: false, reason: `openrouter fetch failed: ${String(e)}` };
  }
  if (res.status === 304 && cached) return { db: cached, fetched: true, reason: "unchanged (304)" };
  if (!res.ok) return { db: cached, fetched: false, reason: `openrouter returned ${res.status}` };

  let body: { data?: OpenRouterModel[] };
  try {
    body = (await res.json()) as { data?: OpenRouterModel[] };
  } catch (e) {
    return { db: cached, fetched: false, reason: `openrouter bad JSON: ${String(e)}` };
  }
  if (!Array.isArray(body.data) || body.data.length < 100) {
    return { db: cached, fetched: false, reason: "openrouter payload looks truncated" };
  }

  const converted = convertOpenRouter(body);
  try {
    fs.mkdirSync(path.dirname(orCache), { recursive: true });
    fs.writeFileSync(orCache, JSON.stringify(converted));
    const tag = res.headers.get("etag");
    if (tag) fs.writeFileSync(orCache + ".etag", tag);
  } catch {
    // best-effort cache
  }
  return { db: converted, fetched: true };
}

// -------------------------------------------------------------------
// Diff
// -------------------------------------------------------------------

/** Models the store has actually seen, excluding zero-cost local agents. */
export function hostedModels(db: Database.Database): string[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT model FROM usage_events
       WHERE model IS NOT NULL AND model <> '' AND COALESCE(cost_usd_reported, 0) = 0
       ORDER BY model`,
    )
    .all() as { model: string }[];
  return rows.map((r) => r.model);
}

/** True when the book has an EXACT dated row for this model (not a borrow). */
function hasExactRow(book: RateBook, model: string): boolean {
  return (book.get(model)?.length ?? 0) > 0;
}

const DIMS = [
  "input_per_m",
  "output_per_m",
  "cache_read_per_m",
  "cache_write_per_m",
  "cache_write_1h_per_m",
] as const;

/** Short labels for the report; the `_per_m` suffix is noise in a table. */
const DIM_LABEL: Record<(typeof DIMS)[number], string> = {
  input_per_m: "in",
  output_per_m: "out",
  cache_read_per_m: "cacheR",
  cache_write_per_m: "cacheW",
  cache_write_1h_per_m: "cacheW-1h",
};

const near = (x: number, y: number): boolean => Math.abs(x - y) < 1e-9;

/**
 * What a dimension ACTUALLY bills at today.
 *
 * An unset `cache_write_1h_per_m` does not mean free — `costFromRates` falls
 * back to the 5m write rate. Comparing against the raw null would report every
 * Anthropic model as infinitely underbilled; the honest delta is 10 vs 6.25.
 */
function effective(r: Rate, d: (typeof DIMS)[number]): number {
  if (d === "cache_write_1h_per_m") return r.cache_write_1h_per_m || (r.cache_write_per_m ?? 0);
  return r[d] ?? 0;
}

/** Dimensions whose live value differs from what we currently bill. */
function changedDims(a: Rate, b: Rate): string[] {
  return DIMS.filter((d) => !near(effective(a, d), effective(b, d))).map((d) => DIM_LABEL[d]);
}

/**
 * Worst-case live/current across dimensions. A dimension we price at zero and
 * upstream prices above zero is infinitely wrong; report it as such rather
 * than letting a division dominate the ranking silently.
 */
function maxRatio(current: Rate, live: Rate): number {
  let worst = 1;
  for (const d of DIMS) {
    const c = effective(current, d);
    const l = effective(live, d);
    if (near(c, l)) continue;
    if (c === 0) return Infinity;
    const r = l / c;
    if (Math.abs(Math.log(r || Number.MIN_VALUE)) > Math.abs(Math.log(worst || 1))) worst = r;
  }
  return worst;
}

function differs(a: Rate, b: Rate): boolean {
  return changedDims(a, b).length > 0;
}

/** Upstream stores per-token floats; x1e6 leaves artifacts like 0.19999999999999998. */
function tidy(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

/**
 * Compare every hosted model in the store against the live DB.
 *
 * `asOf` dates the comparison (and any subsequent write). Models with no exact
 * rate row are reported as `unpriced` regardless of whether their borrowed
 * rate happens to match — a coincidentally-correct fallback is still a
 * landmine for the next model that borrows it.
 */
export function diffRates(
  db: Database.Database,
  priceDb: PriceDb,
  asOf: string,
  fallbackDb?: PriceDb,
): { drift: RateDrift[]; unpriced: Unpriced[] } {
  const book = allModelRates(db);
  const drift: RateDrift[] = [];
  const unpriced: Unpriced[] = [];

  for (const model of hostedModels(db)) {
    // The fallback feed (OpenRouter) is consulted ONLY when the primary has
    // no key for the model AT ALL. Merging the two and letting suffixScan
    // choose was tried and burned us the same day: OpenRouter's top-line
    // price is the cheapest routed OFFER, not the vendor's list — its
    // z-ai/glm-5.2 ($0.18/$0.57) outranked litellm's exact list rate
    // ($1.40/$4.40) because "z-ai" reads as first-party.
    const live = lookupLive(priceDb, model) ?? (fallbackDb ? lookupLive(fallbackDb, model) : null);
    const current = matchAt(book, model, asOf);
    const exact = hasExactRow(book, model);

    if (!exact) {
      unpriced.push({
        model,
        resolvedVia: resolutionKind(book, model, current),
        liveKey: live?.key ?? null,
      });
    }
    if (live && (!exact || differs(current, live.rate))) {
      drift.push({
        model,
        key: live.key,
        origin: (priceDb[live.key] ?? fallbackDb?.[live.key])?._origin ?? "litellm",
        current,
        live: live.rate,
        ratio: maxRatio(current, live.rate),
        dims: changedDims(current, live.rate),
      });
    }
  }
  return { drift, unpriced };
}

function resolutionKind(book: RateBook, model: string, current: Rate): Unpriced["resolvedVia"] {
  if (current.input_per_m === 0 && current.output_per_m === 0) return "none";
  for (const fam of ["opus", "sonnet", "haiku"]) {
    if (model.includes(fam) && book.has(fam)) return "family";
  }
  for (const k of book.keys()) {
    if (k !== model && model.startsWith(k)) return "prefix";
  }
  return "fallback";
}

// -------------------------------------------------------------------
// Apply
// -------------------------------------------------------------------

/**
 * Write drifted rates as dated rows.
 *
 * `effectiveDates` lets the one-time correction backdate each model to its
 * first appearance in the store — today's rates were never right, they were a
 * resolution bug, so stamping them "effective today" would freeze the wrong
 * numbers into history. Routine daily runs pass nothing: a model's FIRST exact
 * row starts at its first use (it was billed at a borrowed rate until now), and
 * a change to a model that already had one starts on `asOf`.
 */
export function applyRates(
  db: Database.Database,
  drift: RateDrift[],
  asOf: string,
  effectiveDates?: Map<string, string>,
): number {
  let n = 0;
  const priced = new Set(allModelRates(db).keys());
  const firstSeen = drift.some((d) => !priced.has(d.model)) ? firstSeenDates(db) : new Map<string, string>();
  for (const d of drift) {
    const row: ModelRate = {
      model: d.model,
      input_per_m: d.live.input_per_m,
      output_per_m: d.live.output_per_m,
      cache_read_per_m: d.live.cache_read_per_m,
      cache_write_per_m: d.live.cache_write_per_m,
      cache_write_1h_per_m: d.live.cache_write_1h_per_m ?? null,
      effective_date:
        effectiveDates?.get(d.model) ?? (priced.has(d.model) ? undefined : firstSeen.get(d.model)) ?? asOf,
      source: d.origin,
    };
    upsertModelRate(db, row);
    n += 1;
  }
  return n;
}

/**
 * The drift an unattended run may write: a first rate for a model with no
 * exact row yet. A change to a model that already has one stays a report —
 * the feeds lag official prices, drop cache tiers and list free-tier entries,
 * so overwriting a verified row needs a human. A live rate of $0 in and out
 * is a free-tier listing, never a model's price.
 */
export function newModelDrift(db: Database.Database, drift: RateDrift[]): RateDrift[] {
  const priced = new Set(allModelRates(db).keys());
  return drift.filter(
    (d) => !priced.has(d.model) && (d.live.input_per_m > 0 || d.live.output_per_m > 0),
  );
}

/** First timestamp each model appears in the store, as YYYY-MM-DD. */
export function firstSeenDates(db: Database.Database): Map<string, string> {
  const rows = db
    .prepare(
      `SELECT model, substr(MIN(ts), 1, 10) AS d FROM usage_events
       WHERE model IS NOT NULL AND ts IS NOT NULL GROUP BY model`,
    )
    .all() as { model: string; d: string | null }[];
  return new Map(rows.filter((r) => r.d).map((r) => [r.model, r.d as string]));
}
