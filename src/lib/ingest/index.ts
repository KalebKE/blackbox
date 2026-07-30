import { getOffset, withStore } from "../store";
import { sourceEnabled } from "../config";
import { seedModelRates } from "../rates";
import * as sessionTags from "./session-tags";
import * as claude from "./claude";
import * as codex from "./codex";
import * as litellm from "./litellm";
import * as lmstudio from "./lmstudio";
import * as gitDeliveries from "./git";
import type { ScanSummary } from "./util";

/**
 * Scan orchestration — the Next.js replacement for the reference's GenServer
 * runner. Scans are offset-tracked and cheap, so instead of a background
 * daemon the dashboard calls `ensureFresh()` on data load: if the last pass
 * is older than the staleness window, run one pass inline (single-flight via
 * a module-level promise so concurrent requests share it).
 *
 * SessionTags runs FIRST so events ingested later in the same pass pick up
 * tag registrations dropped since the previous scan.
 */

export const STALENESS_MS = 2 * 60 * 1000;

export function runAll(
  opts: { full?: boolean; fetch?: boolean; storePath?: string } = {},
): ScanSummary[] {
  const scanners = [
    () => sessionTags.scan({ full: opts.full, storePath: opts.storePath }),
    ...(sourceEnabled("claude")
      ? [() => claude.scan({ full: opts.full, storePath: opts.storePath })]
      : []),
    ...(sourceEnabled("codex")
      ? [() => codex.scan({ full: opts.full, storePath: opts.storePath })]
      : []),
    ...(sourceEnabled("litellm")
      ? [() => litellm.scan({ full: opts.full, storePath: opts.storePath })]
      : []),
    ...(sourceEnabled("lmstudio")
      ? [() => lmstudio.scan({ full: opts.full, storePath: opts.storePath })]
      : []),
    () =>
      gitDeliveries.scan({ full: opts.full, fetch: opts.fetch, storePath: opts.storePath }),
  ];
  // Rates first: pricing.yaml edits reach model_rates on the next pass,
  // not only on manual backfills.
  try {
    withStore((db) => seedModelRates(db), opts.storePath);
  } catch (e) {
    console.warn(`Blackbox rate seed failed: ${e}`);
  }
  const summaries: ScanSummary[] = [];
  for (const scan of scanners) {
    try {
      summaries.push(scan());
    } catch (e) {
      console.warn(`Blackbox ingest scanner failed: ${e}`);
    }
  }
  return summaries;
}

let inflight: Promise<ScanSummary[] | null> | null = null;

/**
 * Run a scan pass if the newest adapter stamp is older than STALENESS_MS.
 * Concurrent callers coalesce onto one pass. Returns the pass summaries, or
 * null when data was already fresh. Set BLACKBOX_NO_INGEST=1 to disable
 * (tests / read-only deployments). `runner` and `storePath` exist for tests.
 */
export async function ensureFresh(
  opts: { storePath?: string; runner?: () => ScanSummary[] } = {},
): Promise<ScanSummary[] | null> {
  if (process.env.BLACKBOX_NO_INGEST === "1") return null;
  if (inflight) return inflight;

  const last = lastScanAt(opts.storePath);
  if (last !== null && Date.now() - last < STALENESS_MS) return null;

  const runner = opts.runner ?? (() => runAll({ storePath: opts.storePath }));
  // The runner is synchronous, so an async-IIFE body would execute — finally
  // included — while the right-hand side is still being evaluated, and the
  // latch assignment would then store the already-settled promise. The latch
  // must be SET before the pass starts and cleared only when it settles;
  // deferring the runner to a microtask guarantees that order.
  const pass = Promise.resolve()
    .then(() => runner())
    .finally(() => {
      inflight = null;
    });
  inflight = pass;
  return pass;
}

function lastScanAt(storePath?: string): number | null {
  try {
    return withStore((db) => {
      const stamps = ["session-tags", "claude", "codex", "litellm", "lmstudio", "git"]
        .map((s) => getOffset(db, s, "last_scan_at"))
        .filter((v): v is string => typeof v === "string")
        .map((v) => Date.parse(v))
        .filter((t) => !Number.isNaN(t));
      return stamps.length > 0 ? Math.max(...stamps) : null;
    }, storePath);
  } catch {
    return null;
  }
}
