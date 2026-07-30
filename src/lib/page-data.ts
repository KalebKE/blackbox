import {
  byModel,
  byTag,
  coverage,
  dailySeries,
  distinctTags,
  fleetSummary,
  totals,
  type MetricsWindow,
} from "@/lib/metrics";
import { editsRows, editsTrendByRepo, outcomeRows, reasoningIntensity } from "@/lib/discipline";
import { deliveryHealth, reworkMatrices } from "@/lib/quality";
import { memoByStoreVersion } from "@/lib/memo";
import { storePath } from "@/lib/store";

/**
 * Everything the dashboard page reads, assembled in one pass and memoized by
 * store version: the all-time cut runs ~a dozen full-table aggregates over a
 * million-plus events (~6s), and nothing in the store changes between scans,
 * so repeat loads serve the cached result until a write moves the db/-wal
 * stats. Exact, never stale.
 */
function assemble(window: MetricsWindow, tag: string | null) {
  const windowDays = window === "all" ? 3650 : window;
  const summary = fleetSummary(window, tag);
  return {
    summary,
    daily: dailySeries(window, tag),
    stacked: dailySeries(14, tag).slice(-14),
    tags: byTag(window),
    models: byModel(window),
    allTags: distinctTags(),
    rework: reworkMatrices(window),
    health: deliveryHealth(window, summary.cost_usd),
    intensity: reasoningIntensity(window),
    edits: editsRows(window),
    editsTrend: editsTrendByRepo(window),
    outcomes: outcomeRows(windowDays),
    chips: coverage(),
    storeTotals: totals(),
  };
}

const cached = memoByStoreVersion("page-data", assemble);

export function pageData(
  window: MetricsWindow,
  tag: string | null,
): ReturnType<typeof assemble> {
  return cached(storePath(), window, tag);
}
