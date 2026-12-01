import {
  combinedBilling,
  modelDimensions,
  modelCombination,
  type BillingMode,
  type ModelDimensions,
} from "./execution-dimensions";
import { quantile } from "../statistics";
import type { CostTotal } from "./economics";
import { wilsonInterval as interval } from "../statistics";
export { wilsonInterval as interval } from "../statistics";
import type { Fact, Filters } from "./efficiency";
import { taskOutcome, type CostDistribution } from "./insights";

export type ComparisonView = "models" | "combinations" | "workflows";
export type QualificationReason =
  | "missing_price"
  | "unknown_outcome"
  | "no_successes"
  | "small_sample"
  | "below_target";
export interface ComparisonCell {
  bucket: string;
  n: number;
  successes: number;
  failures: number;
  outcomes: number;
  unknown: number;
  known_cost: number;
  missing_cost: number;
  cost_per_success: number | null;
  /** Ranking metric: cost / work units delivered by successful PRs in the bucket. */
  cost_per_work_unit: number | null;
  success_rate: number | null;
  interval: [number, number] | null;
  mean_work_units: number;
  cost_distribution: CostDistribution;
}
export interface TaskCandidate {
  key: string;
  label: string;
  observed: boolean;
  cells: ComparisonCell[];
}
export interface ComparisonControls {
  success_target: number;
  min_outcomes: number;
}
export interface ComparisonSelection {
  compare_provider?: string;
  compare_model?: string;
  compare_effort?: string;
  compare_billing?: BillingMode;
}
export interface ComparisonSample {
  units: number | null;
  bucket: string | null;
  models: ModelDimensions[];
  unknownModel: boolean;
  billing: BillingMode;
  workflow: { key: string; label: string; observed: boolean };
  combination: ReturnType<typeof modelCombination>;
  cost: CostTotal;
  outcome: "success" | "failure" | "unknown";
}
export interface TaskComparison {
  samples?: ComparisonSample[];
  buckets: string[];
  models: TaskCandidate[];
  combinations: TaskCandidate[];
  workflows: TaskCandidate[];
  coverage: {
    total: number;
    unsized: number;
    unattributed: number;
    single_model: number;
    mixed_model: number;
    unknown_model: number;
  };
}

export function qualification(
  cell: ComparisonCell,
  controls: ComparisonControls,
): QualificationReason[] {
  const reasons: QualificationReason[] = [];
  if (cell.missing_cost) reasons.push("missing_price");
  if (cell.unknown) reasons.push("unknown_outcome");
  if (!cell.successes) reasons.push("no_successes");
  if (cell.outcomes < controls.min_outcomes) reasons.push("small_sample");
  // The interval's lower bound, so a small lucky sample cannot clear the target.
  if (cell.interval !== null && cell.interval[0] * 100 < controls.success_target)
    reasons.push("below_target");
  return reasons;
}

export function rankCandidates(
  candidates: TaskCandidate[],
  size: string,
  controls: ComparisonControls,
) {
  return candidates
    .flatMap((candidate) => {
      const cell = candidate.cells.find((c) => c.bucket === size);
      if (!cell) return [];
      const reasons = qualification(cell, controls);
      return [{ ...candidate, cell, qualified: reasons.length === 0, reasons }];
    })
    .sort(
      (a, b) =>
        Number(b.qualified) - Number(a.qualified) ||
        (a.cell.cost_per_work_unit ?? Infinity) -
          (b.cell.cost_per_work_unit ?? Infinity) ||
        b.cell.outcomes - a.cell.outcomes ||
        a.key.localeCompare(b.key),
    );
}

/** Each PR contributes its entire cost once. Model capability requires one distinct observed identity. */
export function compareTasks(
  rows: { fact: Fact; units: number | null; bucket: string | null }[],
  filters: Pick<Filters, "basis" | "success">,
  buckets: string[],
): TaskComparison {
  const samples: ComparisonSample[] = rows.map(({ fact: f, units, bucket }) => {
    const ref = f.workflowIdentity;
    return {
      units,
      bucket,
      models: [
        ...new Map(f.models.map((m) => [m.key, modelDimensions(m)])).values(),
      ],
      unknownModel: !!f.unknownModel,
      combination: modelCombination(f.models, !!f.unknownModel),
      billing: combinedBilling([
        ...f.models.flatMap((m) =>
          m.billing_modes?.length ? m.billing_modes : ["unknown" as const],
        ),
        ...(f.unknownModel ? ["unknown" as const] : []),
      ]),
      workflow: {
        key: ref
          ? JSON.stringify([
              "registered",
              ref.id,
              ref.version,
              ref.configuration_hash,
            ])
          : JSON.stringify(["observed", f.workflowSignature ?? f.workflow]),
        label: f.workflow.replace(/^Incomplete ·\s*/, ""),
        observed: !ref,
      },
      cost: f.costs[filters.basis],
      outcome: taskOutcome(f, filters.success),
    };
  });
  return summarizeSamples(samples, buckets);
}

function matchesModel(model: ModelDimensions, selection: ComparisonSelection) {
  return (
    (!selection.compare_provider ||
      model.provider === selection.compare_provider) &&
    (!selection.compare_model || model.model === selection.compare_model) &&
    (!selection.compare_effort || model.effort === selection.compare_effort)
  );
}

/** Filter complete PRs, retaining failures and full workflow costs. Never filter individual retries out of a PR. */
export function filterTaskComparison(
  data: TaskComparison,
  selection: ComparisonSelection,
): TaskComparison {
  if (!data.samples) return data;
  const hasModelFilter =
    selection.compare_provider ||
    selection.compare_model ||
    selection.compare_effort;
  const samples = data.samples.filter(
    (s) =>
      (!selection.compare_billing || s.billing === selection.compare_billing) &&
      (!hasModelFilter || s.models.some((m) => matchesModel(m, selection))),
  );
  return { ...summarizeSamples(samples, data.buckets), samples: data.samples };
}

export function comparisonOptions(
  data: TaskComparison,
  selection: ComparisonSelection,
) {
  const models =
    data.samples?.flatMap((s) => s.models) ?? data.models.map(modelDimensions);
  const unique = (values: string[]) =>
    [...new Set(values)].sort((a, b) => a.localeCompare(b));
  return {
    providers: unique(models.map((m) => m.provider)),
    models: unique(
      models
        .filter(
          (m) =>
            !selection.compare_provider ||
            m.provider === selection.compare_provider,
        )
        .map((m) => m.model),
    ),
    efforts: unique(
      models
        .filter((m) =>
          matchesModel(m, { ...selection, compare_effort: undefined }),
        )
        .map((m) => m.effort),
    ),
  };
}

function summarizeSamples(
  samples: ComparisonSample[],
  buckets: string[],
): TaskComparison {
  const groups = {
    models: new Map<
      string,
      { candidate: TaskCandidate; rows: ComparisonSample[] }
    >(),
    combinations: new Map<
      string,
      { candidate: TaskCandidate; rows: ComparisonSample[] }
    >(),
    workflows: new Map<
      string,
      { candidate: TaskCandidate; rows: ComparisonSample[] }
    >(),
  };
  const coverage = {
    total: samples.length,
    unsized: 0,
    unattributed: 0,
    single_model: 0,
    mixed_model: 0,
    unknown_model: 0,
  };
  function add(
    view: ComparisonView,
    candidate: Omit<TaskCandidate, "cells">,
    row: ComparisonSample,
  ) {
    const group = groups[view].get(candidate.key) ?? {
      candidate: { ...candidate, cells: [] },
      rows: [],
    };
    group.rows.push(row);
    groups[view].set(candidate.key, group);
  }
  for (const row of samples) {
    if (row.units === null) coverage.unsized++;
    if (!row.models.length) {
      coverage.unattributed++;
      continue;
    }
    if (row.unknownModel) coverage.unknown_model++;
    else if (row.models.length === 1) coverage.single_model++;
    else coverage.mixed_model++;
    if (row.units === null) continue;
    if (row.models.length === 1 && !row.unknownModel)
      add(
        "models",
        { key: row.models[0].key, label: row.models[0].label, observed: true },
        row,
      );
    if (row.combination) add("combinations", row.combination, row);
    if (!row.workflow.observed) add("workflows", row.workflow, row);
  }
  function summarize(view: ComparisonView): TaskCandidate[] {
    return [...groups[view].values()]
      .map(({ candidate, rows }) => ({
        ...candidate,
        cells: buckets.flatMap((bucket) => {
          const rs = rows.filter((r) => r.bucket === bucket);
          if (!rs.length) return [];
          const known = rs.reduce((sum, r) => sum + r.cost.known_usd, 0);
          const missing = rs.reduce(
            (sum, r) =>
              sum +
              (r.cost.missing_records || (r.cost.total_usd === null ? 1 : 0)),
            0,
          );
          const successes = rs.filter((r) => r.outcome === "success").length;
          const delivered = rs
            .filter((r) => r.outcome === "success")
            .reduce((sum, r) => sum + r.units!, 0);
          const outcomes = rs.filter((r) => r.outcome !== "unknown").length;
          const unknown = rs.length - outcomes;
          const priced = rs.filter(
            (r) => r.cost.total_usd !== null && !r.cost.missing_records,
          );
          const prices = priced.map((r) => r.cost.total_usd!);
          return [
            {
              bucket,
              n: rs.length,
              successes,
              failures: outcomes - successes,
              outcomes,
              unknown,
              known_cost: known,
              missing_cost: missing,
              cost_per_success:
                !missing && !unknown && successes ? known / successes : null,
              cost_per_work_unit:
                !missing && !unknown && delivered > 0 ? known / delivered : null,
              success_rate: outcomes ? successes / outcomes : null,
              interval: interval(successes, outcomes),
              mean_work_units:
                rs.reduce((sum, r) => sum + r.units!, 0) / rs.length,
              cost_distribution: {
                priced: prices.length,
                unpriced: rs.length - prices.length,
                median: quantile(prices, 0.5),
                p90: quantile(prices, 0.9),
                unsuccessful_costs: priced
                  .filter((r) => r.outcome === "failure")
                  .map((r) => r.cost.total_usd!),
                unknown_costs: priced
                  .filter((r) => r.outcome === "unknown")
                  .map((r) => r.cost.total_usd!),
              },
            },
          ];
        }),
      }))
      .sort((a, b) => a.key.localeCompare(b.key));
  }
  return {
    buckets,
    models: summarize("models"),
    combinations: summarize("combinations"),
    workflows: summarize("workflows"),
    coverage,
    samples,
  };
}

export function comparisonRankings(
  data: TaskComparison,
  controls: ComparisonControls,
) {
  return Object.fromEntries(
    (["models", "combinations", "workflows"] as const).map((view) => [
      view,
      data.buckets.map((size) => {
        const ranked = rankCandidates(data[view], size, controls);
        return {
          bucket: size,
          winner: ranked.find((r) => r.qualified)?.key ?? null,
          ranked: ranked.map((r, i) => ({
            key: r.key,
            rank: r.qualified ? i + 1 : null,
            qualified: r.qualified,
            reasons: r.reasons,
          })),
        };
      }),
    ]),
  );
}
