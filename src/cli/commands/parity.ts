/**
 * Parity gate: compare this TS implementation's metrics against a captured
 * ground-truth JSON produced by the Elixir reference implementation
 * (branch `elixir-reference`) on the SAME canonical store.
 *
 *   blackbox parity /path/to/elixir-parity.json
 *
 * Tokens/SP must match exactly; costs within a cent-level tolerance (both
 * implementations round per-model folds at 6 decimals, but fold order across
 * models is unspecified).
 */

import fs from "node:fs";
import { byModel, bySource, byTag, fleetSummary } from "../../lib/metrics";

export async function run(argv: string[]): Promise<number> {
  const refPath = argv[0];
  if (!refPath) {
    console.error("usage: blackbox parity <elixir-parity.json>");
    return 2;
  }
  return runParity(refPath);
}

function runParity(refPath: string): number {

interface RefSummary {
  tokens_total: number;
  sp_delivered: number;
  tokens_per_sp: number;
  cost_usd: number;
  cost_per_sp: number;
  cache_hit_ratio: number;
}

interface RefFile {
  all: RefSummary;
  d30: RefSummary;
  tags: { key: string; tokens: number; cost_usd: number; sp: number }[];
  sources: { key: string; tokens: number; sp: number }[];
  top_models_30: {
    key: string;
    tokens: number;
    cost_usd: number;
    sp: number;
    cost_per_sp: number | null;
  }[];
}

const ref = JSON.parse(fs.readFileSync(refPath, "utf8")) as RefFile;

let failures = 0;

function check(label: string, actual: unknown, expected: unknown, tolerance = 0): void {
  const ok =
    tolerance > 0 && typeof actual === "number" && typeof expected === "number"
      ? Math.abs(actual - expected) <= tolerance
      : actual === expected ||
        (actual == null && expected == null);
  if (ok) {
    console.log(`  ok  ${label}: ${actual}`);
  } else {
    failures += 1;
    console.error(`FAIL  ${label}: ts=${actual} elixir=${expected}`);
  }
}

const COST_TOL = 0.05;

console.log("== fleet (:all) ==");
const all = fleetSummary("all");
check("tokens_total", all.tokens_total, ref.all.tokens_total);
check("sp_delivered", all.sp_delivered, ref.all.sp_delivered);
check("tokens_per_sp", all.tokens_per_sp, ref.all.tokens_per_sp);
check("cost_usd", all.cost_usd, ref.all.cost_usd, COST_TOL);
check("cost_per_sp", all.cost_per_sp, ref.all.cost_per_sp, 0.01);
check("cache_hit_ratio", all.cache_hit_ratio, ref.all.cache_hit_ratio, 0.0001);

console.log("== fleet (30d) ==");
const d30 = fleetSummary(30);
check("tokens_total", d30.tokens_total, ref.d30.tokens_total);
check("sp_delivered", d30.sp_delivered, ref.d30.sp_delivered);
check("cost_usd", d30.cost_usd, ref.d30.cost_usd, COST_TOL);

console.log("== by_tag (:all) ==");
const tags = new Map(byTag("all").map((r) => [r.key, r]));
for (const t of ref.tags) {
  const row = tags.get(t.key);
  check(`${t.key}.tokens`, row?.tokens, t.tokens);
  check(`${t.key}.cost_usd`, row?.cost_usd, t.cost_usd, COST_TOL);
  check(`${t.key}.sp`, row?.sp, t.sp);
}

console.log("== by_source (:all) ==");
const sources = new Map(bySource("all").map((r) => [r.key, r]));
for (const s of ref.sources) {
  const row = sources.get(s.key);
  check(`${s.key}.tokens`, row?.tokens, s.tokens);
  check(`${s.key}.sp`, row?.sp, s.sp);
}

console.log("== by_model (30d, reference top 5) ==");
const models = new Map(byModel(30).map((r) => [r.key, r]));
for (const m of ref.top_models_30) {
  const row = models.get(m.key);
  check(`${m.key}.tokens`, row?.tokens, m.tokens);
  check(`${m.key}.cost_usd`, row?.cost_usd, m.cost_usd, COST_TOL);
  check(`${m.key}.sp`, row?.sp, m.sp);
  check(`${m.key}.cost_per_sp`, row?.cost_per_sp, m.cost_per_sp, 0.02);
}

  if (failures > 0) {
    console.error(`\nPARITY FAILED: ${failures} mismatches`);
    return 1;
  }
  console.log("\nPARITY OK");
  return 0;
}
