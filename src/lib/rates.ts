import fs from "node:fs";
import path from "node:path";
import yaml from "js-yaml";
import type Database from "better-sqlite3";
import { upsertModelRate, type ModelRate } from "./store";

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
  return process.env.BLACKBOX_PRICING ?? path.join(process.cwd(), "data", "pricing.yaml");
}

export function loadPricing(filePath?: string): PricingFile {
  if (cached && !filePath) return cached;
  let data: PricingFile;
  try {
    data = (yaml.load(fs.readFileSync(filePath ?? pricingPath(), "utf8")) ?? {}) as PricingFile;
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
  const matches = keys.filter((k) => model.startsWith(k)).sort((a, b) => b.length - a.length);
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
 */
export function match(rates: Map<string, ModelRate | Rate>, model: string): Rate {
  const exact = rates.get(model);
  if (exact) return exact as Rate;
  const fam = familyKey(model);
  if (fam && rates.has(fam)) return rates.get(fam) as Rate;
  const prefix = longestPrefixKey([...rates.keys()], model);
  if (prefix) return rates.get(prefix) as Rate;
  if (hostedLike(model)) return (rates.get("gpt-5") as Rate) ?? ZERO_RATE;
  return ZERO_RATE;
}

export interface TokenBuckets {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  reasoning_tokens?: number;
}

/** Pure cost computation (reasoning is billed at the output rate). */
export function costFromRates(r: Rate, tokens: TokenBuckets): number {
  const cost =
    ((tokens.input_tokens ?? 0) * (r.input_per_m ?? 0) +
      ((tokens.output_tokens ?? 0) + (tokens.reasoning_tokens ?? 0)) * (r.output_per_m ?? 0) +
      (tokens.cache_read_tokens ?? 0) * (r.cache_read_per_m ?? 0) +
      (tokens.cache_write_tokens ?? 0) * (r.cache_write_per_m ?? 0)) /
    1_000_000;
  return Math.round(cost * 1e6) / 1e6;
}

/** Seed every yaml model (normalized) into model_rates. */
export function seedModelRates(db: Database.Database, filePath?: string): void {
  const data = loadPricing(filePath);
  const models = data.models ?? {};
  for (const [model, raw] of Object.entries(models)) {
    const r = normalize(raw);
    upsertModelRate(db, {
      model,
      ...r,
      effective_date: data.last_verified ?? null,
      source: "pricing.yaml",
    });
  }
}
