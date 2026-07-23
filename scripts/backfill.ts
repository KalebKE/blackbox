/**
 * Run every ingest adapter once.
 *
 *   npm run backfill             # incremental (saved offsets)
 *   npm run backfill -- --full   # ignore offsets: full restamp pass
 *                                # (dedup-idempotent; v3 columns backfill onto
 *                                # existing rows via the conflict-update path)
 *   npm run backfill -- --fetch  # git fetch each repo first (see remote merges)
 */

import { runAll } from "../src/lib/ingest";
import { totals } from "../src/lib/metrics";
import { seedModelRates } from "../src/lib/rates";
import { withStore } from "../src/lib/store";

const full = process.argv.includes("--full");
const fetch = process.argv.includes("--fetch");

withStore((db) => seedModelRates(db));

console.log(`blackbox backfill (${full ? "full" : "incremental"}${fetch ? ", fetch" : ""})…`);
const started = Date.now();
const summaries = runAll({ full, fetch });
for (const s of summaries) {
  const extra = s.methods ? ` methods=${JSON.stringify(s.methods)}` : "";
  console.log(`  ${s.source}: ${s.count} rows${extra}`);
}
const t = totals();
console.log(
  `done in ${((Date.now() - started) / 1000).toFixed(1)}s — store: ${t.usage_events} usage events, ${t.work_units} work units`,
);
