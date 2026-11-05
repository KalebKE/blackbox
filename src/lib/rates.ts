import type Database from "better-sqlite3";
import * as yaml from "./yaml";
import fs from "node:fs";
import { paths } from "./config";
import { upsertModelRate, type ModelRate, type RateBook } from "./store";

/**
 * Canonical per-model pricing (USD per 1M tokens).
 *
 * Reads `data/pricing.yaml` once per process, exposes family + longest-prefix
 * matching, and seeds every yaml model into the store's `model_rates` table
 * (`source='pricing.yaml'`). Unknown models resolve to the conservative
 * `fallback` rate ONLY when hosted-like (gpt-… / claude-… names) — local models
 * stay zero-cost so on-prem never gets phantom-billed.
 *
 * The yaml uses crew's `cached_input_per_m` name; blackbox normalizes to the
 * canonical-store column names (`cache_read_per_m`). `cache_write_per_m`
 * defaults to input when absent.
 */

export interface Rate {
  input_per_m: number;
  output_per_m: number;
  cache_read_per_m: number;
  cache_write_per_m: number;
  /** 1-hour-TTL cache-write rate; absent/0 means "bill at cache_write_per_m". */
  cache_write_1h_per_m?: number | null;
}

export const ZERO_RATE: Rate = {
  input_per_m: 0,
  output_per_m: 0,
  cache_read_per_m: 0,
  cache_write_per_m: 0,
};

const STALE_THRESHOLD_DAYS = 90;

interface PricingFile {
  last_verified?: string;
  models?: Record<string, Record<string, number>>;
  fallback?: string;
}

let cached: PricingFile | null = null;
let warnedStale = false;

export function pricingPath(): string {
  return paths.pricingFile();
}

export function loadPricing(filePath?: string): PricingFile {
  if (cached && !filePath) return cached;
  let data: PricingFile;
  try {
    data = (yaml.load(fs.readFileSync(filePath ?? pricingPath(), "utf8")) ??
      {}) as PricingFile;
  } catch (e) {
    console.error(`Blackbox rates: failed to load pricing.yaml: ${e}`);
    data = { models: {}, fallback: "gpt-5", last_verified: "1970-01-01" };
  }
  warnIfStale(data);
  if (!filePath) cached = data;
  return data;
}

/** Tests only: drop the module cache. */
export function clearPricingCache(): void {
  cached = null;
  warnedStale = false;
}

function warnIfStale(data: PricingFile): void {
  if (warnedStale || !data.last_verified) return;
  const verified = Date.parse(data.last_verified);
  if (Number.isNaN(verified)) return;
  const ageDays = (Date.now() - verified) / 86_400_000;
  if (ageDays > STALE_THRESHOLD_DAYS) {
    warnedStale = true;
    console.warn(
      `Blackbox rates: pricing.yaml last_verified ${data.last_verified} is ${Math.round(ageDays)} days old (>${STALE_THRESHOLD_DAYS})`,
    );
  }
}

function normalize(raw: Record<string, number> | undefined): Rate {
  if (!raw) return ZERO_RATE;
  const input = raw.input_per_m ?? 0;
  return {
    input_per_m: input,
    output_per_m: raw.output_per_m ?? 0,
    cache_read_per_m: raw.cached_input_per_m ?? 0,
    cache_write_per_m: raw.cache_write_per_m ?? input,
    cache_write_1h_per_m: raw.cache_write_1h_per_m ?? null,
  };
}

function hostedLike(model: string): boolean {
  return (
    model.startsWith("gpt-") ||
    model.startsWith("claude-") ||
    model.includes("opus") ||
    model.includes("sonnet") ||
    model.includes("haiku")
  );
}

function familyKey(model: string): string | null {
  if (model.includes("opus")) return "opus";
  if (model.includes("sonnet")) return "sonnet";
  if (model.includes("haiku")) return "haiku";
  return null;
}

function longestPrefixKey(keys: string[], model: string): string | null {
  const matches = keys
    .filter((k) => model.startsWith(k))
    .sort((a, b) => b.length - a.length);
  return matches[0] ?? null;
}

/** Rates for a model from the yaml (family → prefix → hosted fallback → zero). */
export function ratesFor(model: string, filePath?: string): Rate {
  const data = loadPricing(filePath);
  const models = data.models ?? {};
  if (models[model]) return normalize(models[model]);
  const fam = familyKey(model);
  if (fam && models[fam]) return normalize(models[fam]);
  const prefix = longestPrefixKey(Object.keys(models), model);
  if (prefix) return normalize(models[prefix]);
  const fallback = data.fallback ?? "gpt-5";
  if (models[fallback] && hostedLike(model)) return normalize(models[fallback]);
  return ZERO_RATE;
}

/**
 * Pure rate resolution against a model_rates snapshot (`allModelRates`).
 * Same matching ladder, no yaml — used by metrics so it stays store-only.
 *
 * Single-epoch convenience wrapper over `matchAt`; prefer `matchAt` anywhere
 * an event timestamp is available so dated rates are honored.
 */
export function match(
  rates: Map<string, ModelRate | Rate>,
  model: string,
): Rate {
  const exact = rates.get(model);
  if (exact) return exact as Rate;
  const fam = familyKey(model);
  if (fam && rates.has(fam)) return rates.get(fam) as Rate;
  const prefix = longestPrefixKey([...rates.keys()], model);
  if (prefix) return rates.get(prefix) as Rate;
  if (hostedLike(model)) return (rates.get("gpt-5") as Rate) ?? ZERO_RATE;
  return ZERO_RATE;
}

/** Build a RateBook from loose rows (tests, sync diffing). Newest first. */
export function rateBook(rows: ModelRate[]): RateBook {
  const book: RateBook = new Map();
  for (const r of rows) {
    const list = book.get(r.model);
    if (list) list.push(r);
    else book.set(r.model, [r]);
  }
  for (const list of book.values()) {
    list.sort((a, b) =>
      (b.effective_date ?? "").localeCompare(a.effective_date ?? ""),
    );
  }
  return book;
}

/** Newest row in force at `asOf`; falls back to the OLDEST row when `asOf`
 *  predates every effective_date (a rate we only learned later is still the
 *  best estimate for earlier usage — better than pricing it at zero). */
function inForce(rows: ModelRate[] | undefined, asOf: string): Rate | null {
  if (!rows || rows.length === 0) return null;
  for (const r of rows) {
    if ((r.effective_date ?? "1970-01-01") <= asOf) return r as Rate;
  }
  return rows[rows.length - 1] as Rate;
}

/**
 * Dated rate resolution: the same ladder as `match` (exact → family → longest
 * prefix → hosted fallback → zero), then the row in force at `asOf`.
 *
 * `asOf` is compared lexicographically, so any ISO8601 prefix works — a full
 * event timestamp and a bare `YYYY-MM-DD` both resolve correctly.
 */
export function matchAt(book: RateBook, model: string, asOf: string): Rate {
  const exact = inForce(book.get(model), asOf);
  if (exact) return exact;
  const fam = familyKey(model);
  if (fam) {
    const hit = inForce(book.get(fam), asOf);
    if (hit) return hit;
  }
  const prefix = longestPrefixKey([...book.keys()], model);
  if (prefix) {
    const hit = inForce(book.get(prefix), asOf);
    if (hit) return hit;
  }
  if (hostedLike(model)) return inForce(book.get("gpt-5"), asOf) ?? ZERO_RATE;
  return ZERO_RATE;
}

export interface TokenBuckets {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  /** TOTAL cache-creation tokens (both TTLs). */
  cache_write_tokens?: number;
  /** The 1-hour-TTL slice of cache_write_tokens. */
  cache_write_1h_tokens?: number;
  reasoning_tokens?: number;
}

/**
 * Pure cost computation (reasoning is billed at the output rate).
 *
 * Cache writes are split by TTL: Anthropic bills 1-hour cache creation at 2x
 * input vs 1.25x for the 5-minute default. `cache_write_tokens` is the TOTAL,
 * so the 5m portion is the remainder. Providers without a distinct 1h rate
 * (OpenAI) leave `cache_write_1h_per_m` unset and bill the whole thing at the
 * base rate, so their pricing is unchanged.
 */
export function costFromRates(r: Rate, tokens: TokenBuckets): number {
  const writeTotal = tokens.cache_write_tokens ?? 0;
  const write1h = Math.min(tokens.cache_write_1h_tokens ?? 0, writeTotal);
  const rate1h = r.cache_write_1h_per_m || (r.cache_write_per_m ?? 0);
  const cost =
    ((tokens.input_tokens ?? 0) * (r.input_per_m ?? 0) +
      ((tokens.output_tokens ?? 0) + (tokens.reasoning_tokens ?? 0)) *
        (r.output_per_m ?? 0) +
      (tokens.cache_read_tokens ?? 0) * (r.cache_read_per_m ?? 0) +
      (writeTotal - write1h) * (r.cache_write_per_m ?? 0) +
      write1h * rate1h) /
    1_000_000;
  return Math.round(cost * 1e6) / 1e6;
}

/** Sentinel effective_date for yaml seeds — older than any real rate epoch. */
const YAML_FLOOR = "1970-01-01";

/**
 * Seed every yaml model (normalized) into model_rates AT THE EPOCH FLOOR.
 *
 * The yaml is the family-level floor, not the authority. Dating these rows
 * with `last_verified` (as an earlier version did) made a stale hand-edited
 * rate outrank a live-synced one whenever the sync had backdated it — e.g. a
 * yaml `gpt-5.3-codex` at 2026-06-09 shadowed the correct litellm row dated
 * 2026-04-26. Pinning to the floor keeps the intended precedence: any dated
 * row from a real sync wins, and the yaml still prices everything the sync
 * cannot reach (local/self-hosted models absent upstream).
 *
 * Prior pricing.yaml rows are cleared first so re-seeding after a
 * `last_verified` bump cannot leave an orphaned epoch behind. Rows from other
 * sources are never touched. `last_verified` provenance moves into `source`.
 */
export function seedModelRates(db: Database.Database, filePath?: string): void {
  const data = loadPricing(filePath);
  const models = data.models ?? {};
  const source = data.last_verified
    ? `pricing.yaml@${data.last_verified}`
    : "pricing.yaml";

  // No-op when the seeded rows already match. DELETE + re-INSERT on every
  // scan pass rewrote the table even when pricing.yaml had not changed.
  const current = db
    .prepare(
      `SELECT model, input_per_m, output_per_m, cache_read_per_m, cache_write_per_m,
              cache_write_1h_per_m, source
       FROM model_rates WHERE source LIKE 'pricing.yaml%' AND effective_date = ?
       ORDER BY model`,
    )
    .all(YAML_FLOOR) as Record<string, unknown>[];
  const wanted = Object.entries(models)
    .map(([model, raw]) => ({ model, ...normalize(raw), source }))
    .sort((a, b) => a.model.localeCompare(b.model));
  const same =
    current.length === wanted.length &&
    wanted.every((wRow, i) => {
      const c = current[i];
      return (
        c.model === wRow.model &&
        c.source === wRow.source &&
        (
          [
            "input_per_m",
            "output_per_m",
            "cache_read_per_m",
            "cache_write_per_m",
          ] as const
        ).every((k) => (c[k] ?? null) === (wRow[k] ?? null)) &&
        (c.cache_write_1h_per_m ?? null) === (wRow.cache_write_1h_per_m ?? null)
      );
    });
  if (same) return;

  db.prepare("DELETE FROM model_rates WHERE source LIKE 'pricing.yaml%'").run();
  for (const w of wanted) {
    upsertModelRate(db, { ...w, effective_date: YAML_FLOOR });
  }
}
