import {
  billableEraStart,
  byModel,
  byTag,
  cacheEconomics,
  daysSinceLocalDay,
  coverage,
  dailySeries,
  distinctTags,
  fleetSummary,
  modeSplitSeries,
  spendByAgent,
  totals,
  type MetricsWindow,
} from "@/lib/metrics";
import {
  creationShare,
  editsRows,
  editsTrendByModel,
  editsTrendByRepo,
  outcomeCoverage,
  outcomeRows,
} from "@/lib/discipline";
import { reworkMatrices, spearman } from "@/lib/quality";
import { eventsGap, qualityByModel } from "@/lib/crew-queries";
import { localFirstPassByArm } from "@/lib/agent-activity";
import { subscriptionPlans } from "@/lib/config";
import { loadPlans, proratedFee } from "@/lib/subscription-sync";
import {
  armPerformance,
  costCurve,
  costOfOutput,
  costTrend,
  paretoFrontier,
  priceVsLocalFirstPass,
} from "@/lib/completion";
import { memoByStoreVersion } from "@/lib/memo";
import { storePath, withStoreSnapshot } from "@/lib/store";

/**
 * Everything the dashboard page reads, assembled in one pass and memoized by
 * store version: the all-time cut runs ~a dozen full-table aggregates over a
 * million-plus events (~6s), and nothing in the store changes between scans,
 * so repeat loads serve the cached result until a write moves the db/-wal
 * stats. Exact, never stale.
 */
/**
 * Resolve the "all time" filter to the span blackbox can actually price.
 *
 * Story points reach back as far as git history; token telemetry starts when
 * ingest did. Spanning both meant the all-time ratios divided real spend by
 * story points that predate any spend — 32% of all-time SP delivered against
 * ~zero billable tokens, understating all-time $/SP by a third. Resolving to
 * a concrete day count here (rather than clamping each query) keeps every
 * aggregate on the page — KPI row, charts, tables — covering one range by
 * construction.
 */
function resolveWindow(window: MetricsWindow): MetricsWindow {
  if (window !== "all") return window;
  const era = billableEraStart();
  return era === null ? "all" : daysSinceLocalDay(era);
}

function assemble(window: MetricsWindow, tag: string | null) {
  // ONE pinned view of the store for the whole page. Each aggregate below
  // used to open its own connection, so a background scan committing
  // mid-assembly left the KPI row and the chart under it reading different
  // data — seen live as a 769M-token gap between two numbers that are by
  // definition the same number. withStoreSnapshot also collapses ~12
  // connection open/close cycles into one.
  return withStoreSnapshot(() => assembleInner(resolveWindow(window), tag));
}

// Fixed budget columns for the curve heatmap — round numbers a reader can
// hold, clipped in assemble to at most 2x the window's p95 cap.
const CURVE_BUDGETS = [5, 10, 25, 50, 100, 250];

function assembleInner(window: MetricsWindow, tag: string | null) {
  const summary = fleetSummary(window, tag);
  const daily = dailySeries(window, tag);
  const arms = armPerformance(window, tag);
  // Reuse the tail of the series already in hand whenever it reaches back far
  // enough; only a narrower window than the stacked view needs its own query.
  const wide = window === "all" || window >= 14;
  return {
    summary,
    daily,
    stacked: (wide ? daily : dailySeries(14, tag)).slice(-14),
    tags: byTag(window),
    models: byModel(window),
    allTags: distinctTags(),
    rework: reworkMatrices(window),
    edits: editsRows(window),
    // Two cuts of the same metric, and the order matters. BY MODEL is the
    // readable one: model is a first-order driver here and the roster churned
    // mid-series, so it holds the confound still. BY REPO answers "where",
    // but its lines move with the week's model mix as much as with behavior —
    // it is shown second, and captioned as such.
    editsTrend: editsTrendByModel(window).map((m) => ({
      label: m.model,
      weeks: m.weeks,
      events: m.events,
    })),
    editsTrendRepo: editsTrendByRepo(window).map((r) => ({
      label: r.repo,
      weeks: r.weeks,
      events: r.events,
    })),
    // Weekly share of touches that CREATED a file — the companion line that
    // says whether a ratchet move was discipline or just scaffolding volume.
    creation: creationShare(window),
    modeSplit: modeSplitSeries(window),
    cache: cacheEconomics(window, tag),
    // Cost of OUTPUT — dollars per delivery that survived the rework
    // verifier, with the failures still in the numerator. Independent of
    // skeleton-crew by construction (git history + our own usage), so the two
    // systems' numbers can be compared rather than one restating the other.
    output: costOfOutput(window, tag),
    costTrendWeeks: costTrend(window, tag),
    arms,
    // The cost CURVE sliced at fixed budgets — R(b) per arm plus AUC. The
    // heatmap consumes slices, not the closure (functions don't survive the
    // memo/serialization boundary).
    curve: (() => {
      const c = costCurve(window, tag);
      const budgets = CURVE_BUDGETS.filter((b) => b <= c.cap * 2);
      const perf = new Map(arms.map((a) => [a.arm, a]));
      return {
        budgets,
        cap: c.cap,
        coverage: c.coverage,
        hidden: c.arms.filter((a) => !(perf.get(a.arm)?.reliable)).length,
        rows: c.arms
          .filter((a) => perf.get(a.arm)?.reliable)
          .map((a) => ({
            arm: a.arm,
            n: a.n,
            auc: a.auc,
            costPerClean: perf.get(a.arm)?.cost_per_clean ?? null,
            slices: budgets.map((b) => a.at(b)),
          })),
      };
    })(),
    armsFrontier: paretoFrontier(arms),
    // The calibration check the edits panels must pass before claiming a
    // direction: rank-correlate per-model no-read-edit rate with per-model
    // clean rate (arms pooled). Floors match the panels' own evidence bars
    // (>=50 edits, >=10 share-weighted deliveries). Null until 5 models
    // clear both — and as long as it IS null-ish, the page says so instead
    // of saying "lower is better".
    editsOutcomeLink: (() => {
      const clean = new Map<string, { n: number; c: number }>();
      for (const a of arms) {
        const model = a.arm.split(" / ")[0];
        const e = clean.get(model) ?? { n: 0, c: 0 };
        e.n += a.n;
        e.c += (a.clean_rate ?? 0) * a.n;
        clean.set(model, e);
      }
      const pairs = editsRows(window)
        .filter((e) => e.n >= 50)
        .flatMap((e) => {
          const perf = clean.get(e.model);
          return perf && perf.n >= 10 ? [{ x: e.pct, y: perf.c / perf.n }] : [];
        });
      const rho = spearman(pairs);
      return rho === null ? null : { rho, models: pairs.length };
    })(),
    chips: coverage(),
    storeTotals: totals(),
  };
}

/**
 * The EFFECTIVE-dollar lane: for each agent the operator marked as
 * subscription-billed (config.yaml `subscriptions:`), replace its list spend
 * with the prorated plan fee. List is what the meter would have read;
 * effective is what leaves the bank. Leverage = list ÷ effective per agent.
 * Empty when nothing is configured or the plan catalog cache is absent —
 * the UI then keeps showing list-only with its "upper bound" caveat.
 */
function effectiveLane(window: MetricsWindow, resolvedDays: number) {
  const cfg = subscriptionPlans();
  const catalog = loadPlans();
  if (Object.keys(cfg).length === 0 || catalog === null) return null;

  const listByAgent = spendByAgent(window);
  const agents: {
    agent: string;
    plan: string;
    provider: string;
    listUsd: number;
    effectiveUsd: number;
    leverage: number | null;
  }[] = [];
  let listCovered = 0;
  let effective = 0;
  for (const [agent, planId] of Object.entries(cfg)) {
    const plan = catalog.plans.find((p) => p.id === planId);
    const fee = plan?.price.monthly ?? null;
    if (fee == null) continue; // unknown plan id — skip loudly in the UI list
    const listUsd = listByAgent.get(agent) ?? 0;
    const effectiveUsd = Math.round(proratedFee(fee, resolvedDays) * 100) / 100;
    agents.push({
      agent,
      plan: planId,
      provider: plan!.provider,
      listUsd,
      effectiveUsd,
      leverage: effectiveUsd > 0 ? Math.round((listUsd / effectiveUsd) * 10) / 10 : null,
    });
    listCovered += listUsd;
    effective += effectiveUsd;
  }
  if (agents.length === 0) return null;
  return {
    agents,
    catalogUpdated: catalog.lastUpdated.slice(0, 10),
    /** total effective spend for the window: subscription fees + everything
     *  NOT covered by a subscription at list. */
    totalUsd: (fleetListUsd: number) =>
      Math.round((fleetListUsd - listCovered + effective) * 100) / 100,
  };
}

const cached = memoByStoreVersion("page-data", assemble);

/**
 * Outcome anchors read crew's events.db — a foreign, actively-written store.
 * Stamping it into the page memo key looked right and was a disaster: its
 * `-wal` mtime moves every few seconds even when nothing changes, so the
 * cache was thrown away on EVERY render and each page load paid the full
 * ~17s recompute. The query is ~100ms, so the honest fix is to leave it out
 * of the cache entirely and read it fresh — always current, never stale.
 */
export function pageData(
  window: MetricsWindow,
  tag: string | null,
): ReturnType<typeof assemble> & {
  outcomes: ReturnType<typeof outcomeRows>;
  /** How many crew work items the outcome anchors could attribute. */
  outcomeCoverage: ReturnType<typeof outcomeCoverage>;
  /** Hole in crew's event history (archive end -> live start), if any. */
  crewGap: { from: string; to: string } | null;
  /** Two-axis join: $/clean (git+telemetry) × CI first-pass (crew gates). */
  priceFirstPass: ReturnType<typeof priceVsLocalFirstPass>;
  /** Per-model local test/build first-pass rate, from harness hooks. */
  localFirstPass: ReturnType<typeof localFirstPassByArm>;
  /** The day "all time" was clamped to, for the UI to state plainly. */
  coverageFrom: string | null;
  /** Effective-dollar lane; null until subscriptions are configured. */
  effective: {
    agents: {
      agent: string;
      plan: string;
      provider: string;
      listUsd: number;
      effectiveUsd: number;
      leverage: number | null;
    }[];
    catalogUpdated: string;
    spendUsd: number;
    costPerClean: number | null;
  } | null;
} {
  const era = window === "all" ? billableEraStart() : null;
  const resolved = resolveWindow(window);
  const windowDays = resolved === "all" ? 3650 : resolved;
  const data = cached(storePath(), window, tag);
  const outcomes = outcomeRows(windowDays);
  const crewGap = eventsGap();
  const effective = effectiveLane(resolved, windowDays);
  // Read fresh (the events file is tailed continuously, so a memoized copy would lag),
  // but ONCE — priceFirstPass and localFirstPass both need it and both used to call it.
  const localFirstPass = localFirstPassByArm(resolved);
  return {
    ...data,
    outcomes,
    outcomeCoverage: outcomeCoverage(windowDays),
    crewGap,
    // Two-axis join: memoized cost data × fresh crew gates. Lives out here
    // with the other events.db read for the same reason outcomes does.
    // Arm-level: both axes at (model, effort) grain. CI first-pass cannot be
    // split by effort — crew records none — so it stays the independent
    // cross-check in Outcome Anchors rather than this chart's y axis.
    priceFirstPass: priceVsLocalFirstPass(data.arms, localFirstPass.models),
    // Hook-captured outcomes. Read fresh like the crew anchors: the events
    // file is tailed continuously, so a memoized copy would lag the store.
    localFirstPass,
    coverageFrom: era,
    effective:
      effective === null
        ? null
        : {
            agents: effective.agents,
            catalogUpdated: effective.catalogUpdated,
            spendUsd: effective.totalUsd(data.summary.cost_usd),
            costPerClean:
              data.output.clean > 0
                ? Math.round((effective.totalUsd(data.output.spend_usd) / data.output.clean) * 100) /
                  100
                : null,
          },
  };
}
