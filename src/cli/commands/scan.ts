import { runAll } from "../../lib/ingest";
import { totals } from "../../lib/metrics";
import { hasFlag } from "../args";

/**
 * Run every ingest adapter once (formerly `npm run backfill`).
 *
 *   blackbox scan            # incremental (saved offsets)
 *   blackbox scan --full     # ignore offsets: full restamp pass
 *   blackbox scan --fetch    # git fetch each repo first (see remote merges)
 */
export async function run(argv: string[]): Promise<number> {
  const full = hasFlag(argv, "--full");
  const fetch = hasFlag(argv, "--fetch");

  console.log(`blackbox scan (${full ? "full" : "incremental"}${fetch ? ", fetch" : ""})…`);
  const started = Date.now();
  const summaries = runAll({ full, fetch });
  for (const s of summaries) {
    const extra = s.methods ? ` methods=${JSON.stringify(s.methods)}` : "";
    const unread = s.read_errors ? ` — ${s.read_errors} file(s) UNREADABLE (see blackbox doctor)` : "";
    console.log(`  ${s.source}: ${s.count} rows${extra}${unread}`);
  }
  const t = totals();
  console.log(
    `done in ${((Date.now() - started) / 1000).toFixed(1)}s — store: ${t.usage_events} usage events, ${t.work_units} work units`,
  );
  return 0;
}
