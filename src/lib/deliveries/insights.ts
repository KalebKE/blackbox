import { quantile } from "../statistics";
import type { Fact, Filters } from "./efficiency";

export interface SpendPart {
  prs: number;
  known_usd: number;
  missing_records: number;
}
export interface MergeSpend {
  merged: SpendPart;
  unmerged: SpendPart;
  total_usd: number | null;
  unmerged_share: number | null;
}
export interface CostDistribution {
  priced: number;
  unpriced: number;
  median: number | null;
  p90: number | null;
  unsuccessful_costs: number[];
  unknown_costs: number[];
}

export function factCosts(f: Fact, basis: Filters["basis"], model?: string) {
  return model
    ? f.models.filter((m) => m.key === model).map((m) => m.costs[basis])
    : [f.costs[basis]];
}

/** Same cost attribution as the headline and timeline; merge status is independent of clean verification. */
export function spendByMerge(
  rows: Fact[],
  basis: Filters["basis"],
  model?: string,
): MergeSpend {
  const merged = { prs: 0, known_usd: 0, missing_records: 0 };
  const unmerged = { prs: 0, known_usd: 0, missing_records: 0 };
  for (const f of rows) {
    const part = f.merged ? merged : unmerged;
    part.prs++;
    for (const c of factCosts(f, basis, model)) {
      part.known_usd += c.known_usd;
      part.missing_records +=
        c.missing_records || (c.total_usd === null ? 1 : 0);
    }
  }
  const total = merged.known_usd + unmerged.known_usd;
  const complete = merged.missing_records + unmerged.missing_records === 0;
  return {
    merged,
    unmerged,
    total_usd: complete ? total : null,
    unmerged_share: complete && total > 0 ? unmerged.known_usd / total : null,
  };
}

export function taskOutcome(
  f: Fact,
  success: Filters["success"],
): "success" | "failure" | "unknown" {
  if (!f.closed) return "unknown";
  // A merged PR later reverted, or failed by a trusted gate, is not a delivery.
  if (success === "merged")
    return f.merged && f.tier !== "failed" ? "success" : "failure";
  if (f.tier === "verified-clean") return "success";
  return ["assisted-code", "assisted-prompt", "failed"].includes(f.tier)
    ? "failure"
    : "unknown";
}

/** Whole-PR prices, including unsuccessful attempts. Partial subtotals are never treated as full PR prices. */
export function costDistribution(
  rows: Fact[],
  basis: Filters["basis"],
  success: Filters["success"],
): CostDistribution {
  const prices: number[] = [],
    unsuccessful_costs: number[] = [],
    unknown_costs: number[] = [];
  for (const f of rows) {
    const c = f.costs[basis];
    if (c.total_usd === null || c.missing_records) continue;
    prices.push(c.total_usd);
    const outcome = taskOutcome(f, success);
    if (outcome === "failure") unsuccessful_costs.push(c.total_usd);
    if (outcome === "unknown") unknown_costs.push(c.total_usd);
  }
  return {
    priced: prices.length,
    unpriced: rows.length - prices.length,
    median: quantile(prices, 0.5),
    p90: quantile(prices, 0.9),
    unsuccessful_costs,
    unknown_costs,
  };
}
