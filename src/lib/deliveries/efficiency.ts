import { billingModes, modelCombination, type BillingMode } from "./execution-dimensions";
import { configPath } from "../config";
import { teamMode } from "../team/config";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { z } from "zod";
import { withStore } from "../store";
import { workflowHash } from "./economics";
import { deliveryConfig } from "./config";
import {
  deliveryDashboard,
  type CostBasis,
  type CostTotal,
  type DeliveryTier,
} from "./economics";
import { hash } from "./ledger";
import { compareTasks, filterTaskComparison, comparisonRankings, interval } from "./task-comparison";
import { factCosts, spendByMerge } from "./insights";
export { interval } from "./task-comparison";

export const scoreProfileSchema = z
  .object({
    version: z.string().min(1).default("work-v1"),
    complexity_weight: z.number().min(0).max(1).default(0.5),
    complexity_anchor: z.number().positive().default(3),
    hours_anchor: z.number().positive().default(4),
    buckets: z
      .array(z.number().positive())
      .min(1)
      .default([0.5, 1, 2, 4, 8, 16]),
  })
  .refine(
    (p) => p.buckets.every((n, i) => i === 0 || n > p.buckets[i - 1]),
    "bucket boundaries must increase",
  );
export type ScoreProfile = z.infer<typeof scoreProfileSchema>;
export function workUnits(points: number, hours: number, p: ScoreProfile) {
  return (
    (p.complexity_weight * points) / p.complexity_anchor +
    ((1 - p.complexity_weight) * hours) / p.hours_anchor
  );
}
export function bucket(score: number, p: ScoreProfile) {
  const i = p.buckets.findIndex((b) => score < b);
  return i < 0
    ? `${p.buckets.at(-1)}+`
    : i === 0
      ? `<${p.buckets[0]}`
      : `${p.buckets[i - 1]}–<${p.buckets[i]}`;
}
export interface Fact {
  id: string;
  repo: string;
  title: string;
  urls: string[];
  date: string | null;
  tier: DeliveryTier;
  closed: boolean;
  merged: boolean;
  eligible: boolean;
  points: number | null;
  hours: number | null;
  low: number | null;
  high: number | null;
  scope: string;
  type: string;
  workflow: string;
  workflowIncomplete: boolean;
  workflowIdentity?: {
    id: string;
    version: string;
    configuration_hash: string;
  };
  workflowSignature?: string;
  unknownModel?: boolean;
  costs: Record<CostBasis, CostTotal>;
  models: { key: string; label: string; billing_modes?: BillingMode[]; costs: Record<CostBasis, CostTotal> }[];
}
export interface Snapshot {
  spend?: {
    day: string | null;
    model: string;
    costs: Record<CostBasis, CostTotal>;
  }[];
  workflow_definitions?: ReturnType<typeof deliveryConfig>["workflows"];
  generated_at: string;
  configuration: string;
  configurations: string[];
  facts: Fact[];
  unallocated: Record<CostBasis, CostTotal>;
}
export function cachePath(configuration?: string) {
  return path.join(
    process.env.BLACKBOX_EFFICIENCY_DIR ?? (teamMode() ? path.join(path.dirname(configPath()), "efficiency") : path.join(os.homedir(), ".blackbox", "efficiency")),
    `${configuration ? hash(configuration) : "latest"}.json`,
  );
}
export function refreshEfficiency(
  storePath?: string,
  configuration?: string,
): Snapshot {
  for (const w of deliveryConfig().workflows) {
    const fingerprint = workflowHash(w.configuration);
    withStore((db) => {
      const id = `workflow-definition:${w.id}:${w.version}`;
      const prior = db
        .prepare("SELECT payload_json FROM delivery_events WHERE id=?")
        .get(id) as { payload_json: string } | undefined;
      if (
        prior &&
        JSON.parse(prior.payload_json).configuration_hash !== fingerprint
      )
        throw new Error(
          `Workflow ${w.id}@${w.version} changed; create a new version`,
        );
      db.prepare("INSERT OR IGNORE INTO delivery_events VALUES (?,?,?,?)").run(
        id,
        "workflow-definition",
        new Date().toISOString(),
        JSON.stringify({ ...w, configuration_hash: fingerprint }),
      );
    }, storePath);
  }
  const d = deliveryDashboard({
    basis: "api_equivalent_usd",
    storePath,
    configuration,
  });
  const facts: Fact[] = d.deliveries.map((v) => ({
    id: v.id,
    repo: [...new Set(v.members.map((p) => p.repo))].sort().join(" + "),
    title: v.members.map((p) => p.title).join(" · "),
    urls: v.members.map((p) => p.url),
    date: v.members.every((p) => p.state === "closed")
      ? v.members
          .map((p) => p.merged_at ?? p.closed_at ?? p.updated_at)
          .sort()
          .at(-1)!
      : null,
    closed: v.members.every((p) => p.state === "closed"),
    merged: v.members.every((p) => !!p.merged_at),
    eligible: v.members.every((p) => p.base_branch === p.delivery_branch),
    tier: v.tier,
    points: v.assessment?.complexity_points ?? null,
    hours: v.assessment?.expert_hours.central ?? null,
    low: v.assessment?.expert_hours.low ?? null,
    high: v.assessment?.expert_hours.high ?? null,
    scope: v.assessment?.scope ?? "unknown",
    type: v.assessment?.task_type ?? "unknown",
    workflow: v.workflow_label,
    workflowIncomplete: !v.workflow_complete,
    workflowIdentity: v.workflow_identity,
    workflowSignature: v.workflow_signature,
    unknownModel: v.execution.some((e) => JSON.parse(e.arm)[1] === "unknown"),
    costs: v.costs,
    models: v.execution
      .filter((e) => JSON.parse(e.arm)[1] !== "unknown")
      .map((e) => {
        const a = JSON.parse(e.arm);
        return {
          key: JSON.stringify([a[0], a[1], a[3]]),
          label: [a[0], a[1], a[3]].filter(Boolean).join(" / "),
          billing_modes: e.billing_modes,
          costs: e.costs,
        };
      }),
  }));
  const snapshot = {
    spend: d.spend,
    workflow_definitions: deliveryConfig().workflows,
    generated_at: new Date().toISOString(),
    configuration: d.configuration,
    configurations: d.configurations,
    facts,
    unallocated: d.coverage.unallocated,
  };
  for (const file of [
    cachePath(d.configuration),
    ...(!configuration ? [cachePath()] : []),
  ]) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(snapshot), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }
  return snapshot;
}
export function readEfficiency(configuration?: string): Snapshot | null {
  try {
    return JSON.parse(fs.readFileSync(cachePath(configuration), "utf8"));
  } catch {
    return null;
  }
}
export const efficiencyQuery = z.preprocess(
  (v) =>
    v && typeof v === "object"
      ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== ""))
      : v,
  z.object({
    cohort: z.enum(["all", "comparable"]).default("all"),
    basis: z
      .enum(["api_equivalent_usd", "charged_usd", "marginal_usd"])
      .default("api_equivalent_usd"),
    success: z.enum(["merged", "clean"]).default("merged"),
    window: z.enum(["30", "90", "all"]).default("90"),
    from: z.string().date().optional(),
    to: z.string().date().optional(),
    interval: z.enum(["week", "day"]).default("week"),
    timezone: z
      .string()
      .refine((t) => {
        try {
          new Intl.DateTimeFormat("en", { timeZone: t });
          return true;
        } catch {
          return false;
        }
      })
      .default(Intl.DateTimeFormat().resolvedOptions().timeZone),
    repo: z.string().optional(),
    task_type: z.string().optional(),
    scope: z.string().optional(),
    model: z.string().optional(),
    workflow: z.string().optional(),
    combination: z.string().optional(),
    configuration: z.string().optional(),
    score_version: z.string().optional(),
    bucket: z.string().optional(),
    period: z.string().optional(),
    view: z.enum(["models", "combinations", "workflows"]).default("models"),
    timeline: z.enum(["efficiency", "spend", "work"]).default("efficiency"),
    comparison_metric: z
      .enum(["efficiency", "predictability"])
      .default("efficiency"),
    compare_bucket: z.string().optional(),
    compare_provider: z.string().optional(),
    compare_model: z.string().optional(),
    compare_effort: z.string().optional(),
    compare_billing: z.enum(billingModes).optional(),
    success_target: z.coerce.number().min(0).max(100).default(90),
    min_outcomes: z.coerce.number().int().min(1).max(100000).default(10),
  }),
);
export type Filters = z.infer<typeof efficiencyQuery>;
const dateFormatters = new Map<string, Intl.DateTimeFormat>();
export function period(date: string, filters: Filters) {
  let formatter = dateFormatters.get(filters.timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: filters.timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    dateFormatters.set(filters.timezone, formatter);
  }
  const parts = formatter.formatToParts(new Date(date));
  const val = (t: string) => parts.find((p) => p.type === t)!.value;
  const day = `${val("year")}-${val("month")}-${val("day")}`;
  if (filters.interval === "day") return day;
  const d = new Date(day + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}
function prepareAnalysis(
  snapshot: Snapshot,
  filters: Filters,
  profile: ScoreProfile,
  now: number,
) {
  const periods = new Map<string, string>();
  const periodFor = (
    date: string,
    interval: Filters["interval"] = filters.interval,
  ) => {
    const key = `${interval}:${date}`;
    let value = periods.get(key);
    if (value === undefined) {
      value = period(date, { ...filters, interval });
      periods.set(key, value);
    }
    return value;
  };
  const scoreVersion = `${profile.version}:${hash(profile).slice(0, 12)}`;
  if (filters.score_version && filters.score_version !== scoreVersion)
    throw new Error("Unknown score version");
  const sized = (f: Fact) => f.points !== null && f.hours !== null;
  const units = (f: Fact, h = f.hours) =>
    sized(f) ? workUnits(f.points!, h!, profile) : null;
  const isSuccess = (f: Fact) =>
    filters.success === "merged"
      ? f.merged === true
      : f.tier === "verified-clean";
  const matching = snapshot.facts.filter(
    (f) =>
      (!filters.repo || f.repo === filters.repo) &&
      (!filters.task_type || f.type === filters.task_type) &&
      (!filters.scope || f.scope === filters.scope) &&
      (!filters.workflow || f.workflow === filters.workflow) &&
      (!filters.combination || modelCombination(f.models, !!f.unknownModel)?.key === filters.combination) &&
      (!filters.model || f.models.some((m) => m.key === filters.model)),
  );
  const base = matching.filter(
    (f) =>
      filters.cohort !== "comparable" ||
      (f.costs[filters.basis].total_usd !== null && (sized(f) || !f.merged)),
  );
  const since =
    filters.from ??
    (filters.window === "all"
      ? "0000-01-01"
      : new Date(
          Date.parse(
            period(new Date(now).toISOString(), {
              ...filters,
              interval: "day",
            }) + "T12:00:00Z",
          ) -
            (Number(filters.window) - 1) * 86400000,
        )
          .toISOString()
          .slice(0, 10));
  const activity = base.filter(
    (f) =>
      f.closed &&
      f.eligible &&
      f.date &&
      periodFor(f.date, "day") >= since &&
      (!filters.to || periodFor(f.date, "day") <= filters.to) &&
      !(filters.success === "clean" && f.tier === "pending"),
  );
  const terminal = activity.filter((f) => f.models.length);
  const selected = terminal.filter(
    (f) =>
      (!filters.bucket ||
        (filters.bucket === "Unsized"
          ? units(f) === null
          : units(f) !== null &&
            bucket(units(f)!, profile) === filters.bucket)) &&
      (!filters.period || periodFor(f.date!) === filters.period),
  );
  function stats(rows: Fact[], model?: string) {
    let known = 0,
      missing = 0,
      credit = 0,
      lo = 0,
      hi = 0,
      successes = 0,
      outcomes = 0,
      unscored = 0,
      records = 0;
    for (const f of rows) {
      const costs = factCosts(f, filters.basis, model);
      for (const c of costs) {
        known += c.known_usd;
        missing += c.missing_records;
        records += c.records;
        if (c.total_usd === null && c.missing_records === 0) missing++;
      }
      const ok = isSuccess(f);
      if (filters.success === "merged" || f.tier !== "unverified") outcomes++;
      if (ok) {
        successes++;
        if (sized(f)) {
          credit += units(f)!;
          lo += units(f, f.low)!;
          hi += units(f, f.high)!;
        } else unscored++;
      }
    }
    return {
      n: rows.length,
      successes,
      outcomes,
      unknown: rows.length - outcomes,
      shared: rows.filter((f) => new Set(f.models.map((m) => m.key)).size > 1)
        .length,
      known_cost: known,
      missing_cost: missing,
      records,
      work_units: credit,
      unscored_successes: unscored,
      efficiency: !missing && credit > 0 ? known / credit : null,
      range: !missing && lo > 0 ? [known / hi, known / lo] : null,
      success_rate: outcomes ? successes / outcomes : null,
      interval: interval(successes, outcomes),
      provisional: unscored > 0,
      low_sample: outcomes < 10,
    };
  }
  const labels = [
    ...profile.buckets.map((n, i) =>
      i === 0 ? `<${n}` : `${profile.buckets[i - 1]}–<${n}`,
    ),
    `${profile.buckets.at(-1)}+`,
  ];
  const heatLabels = [...labels, "Unsized"];
  const activitySelected = activity.filter(
    (f) =>
      (!filters.bucket ||
        (filters.bucket === "Unsized"
          ? units(f) === null
          : units(f) !== null &&
            bucket(units(f)!, profile) === filters.bucket)) &&
      (!filters.period || periodFor(f.date!) === filters.period),
  );
  const present = [
      ...new Set(activitySelected.map((f) => periodFor(f.date!))),
    ].sort(),
    dates: string[] = [];
  if (present.length) {
    const cursor = new Date(present[0] + "T12:00:00Z"),
      end = present.at(-1)!;
    while (cursor.toISOString().slice(0, 10) <= end) {
      dates.push(cursor.toISOString().slice(0, 10));
      cursor.setUTCDate(
        cursor.getUTCDate() + (filters.interval === "week" ? 7 : 1),
      );
    }
  }
  const spendRows = snapshot.spend?.filter(
    (r) =>
      (!filters.model || r.model === filters.model) &&
      (!r.day || (r.day >= since && (!filters.to || r.day <= filters.to))),
  );
  const fleetParts = spendRows
    ? spendRows.map((r) => r.costs[filters.basis])
    : [
        ...snapshot.facts.map((f) => f.costs[filters.basis]),
        snapshot.unallocated[filters.basis],
      ].filter(Boolean);
  const fleet = {
    known_usd: fleetParts.reduce((n, c) => n + c.known_usd, 0),
    missing_records: fleetParts.reduce((n, c) => n + c.missing_records, 0),
    records: fleetParts.reduce((n, c) => n + c.records, 0),
    calendar_scoped: !!spendRows,
    unknown_date:
      spendRows
        ?.filter((r) => !r.day)
        .reduce((n, r) => n + r.costs[filters.basis].records, 0) ?? 0,
  };
  const openSpend = stats(
    base.filter((f) => !f.closed),
    filters.model,
  );
  // Recommendations must include unpriced failures and unknown clean outcomes even when the cards use the comparable cohort.
  const comparisonRows = matching
    .filter(
      (f) =>
        f.closed &&
        f.eligible &&
        f.date &&
        periodFor(f.date, "day") >= since &&
        (!filters.to || periodFor(f.date, "day") <= filters.to) &&
        (!filters.period || periodFor(f.date!) === filters.period),
    )
    .map((f) => ({
      fact: f,
      units: units(f),
      bucket: units(f) === null ? null : bucket(units(f)!, profile),
    }))
    .filter(
      (r) =>
        !filters.bucket ||
        (filters.bucket === "Unsized"
          ? r.units === null
          : r.bucket === filters.bucket),
    );
  const comparison = filterTaskComparison(compareTasks(comparisonRows, filters, labels), filters);
  const task_comparison = {
    ...comparison,
    controls: {
      success_target: filters.success_target,
      min_outcomes: filters.min_outcomes,
    },
    rankings: comparisonRankings(comparison, filters),
  };

  const selectedByPeriod = new Map<string, Fact[]>();
  for (const f of selected) {
    const date = periodFor(f.date!),
      rows = selectedByPeriod.get(date) ?? [];
    rows.push(f);
    selectedByPeriod.set(date, rows);
  }
  function workBySize(rows: Fact[]) {
    const groups = new Map(
      labels.map((label) => [
        label,
        { bucket: label, work_units: 0, deliveries: 0 },
      ]),
    );
    for (const f of rows) {
      const size = units(f);
      if (!isSuccess(f) || size === null) continue;
      const group = groups.get(bucket(size, profile))!;
      group.work_units += size;
      group.deliveries++;
    }
    return [...groups.values()];
  }

  const summary = {
    task_comparison,
    workflow_definitions: snapshot.workflow_definitions ?? [],
    schema_version: "1.0",
    generated_at: snapshot.generated_at,
    configuration: snapshot.configuration,
    score_version: scoreVersion,
    profile,
    filters,
    totals: {
      ...stats(selected, filters.model),
      spend_by_outcome: spendByMerge(selected, filters.basis, filters.model),
    },
    trend: dates.map((date) => {
      const rows = selectedByPeriod.get(date) ?? [];
      return {
        date,
        ...stats(rows, filters.model),
        spend_by_outcome: spendByMerge(rows, filters.basis, filters.model),
        work_by_size: workBySize(rows),
      };
    }),
    activity_trend: dates.map((date) => ({
      date,
      total: activitySelected.filter((f) => periodFor(f.date!) === date).length,
      linked: activitySelected.filter(
        (f) => f.models.length && periodFor(f.date!) === date,
      ).length,
    })),
    buckets: heatLabels,
    coverage: {
      fleet,
      open_spend: {
        known_usd: openSpend.known_cost,
        missing_records: openSpend.missing_cost,
      },
      unallocated: snapshot.unallocated[filters.basis],
      unattributed: base.filter((f) => !f.models.length).length,
      unbucketed: terminal.filter((f) => !sized(f)).length,
      open: base.filter((f) => !f.closed).length,
      pending: base.filter((f) => f.tier === "pending").length,
      excluded_branch: base.filter((f) => !f.eligible).length,
    },
    options: {
      repos: [...new Set(snapshot.facts.map((f) => f.repo))].sort(),
      models: [
        ...new Map(
          snapshot.facts.flatMap((f) =>
            f.models.map((m) => [m.key, m.label] as const),
          ),
        ),
      ],
      workflows: [...new Set(snapshot.facts.filter(f => f.workflowIdentity).map((f) => f.workflow))].sort(),
      combinations: [...new Map(snapshot.facts.flatMap(f => { const c = modelCombination(f.models, !!f.unknownModel); return c ? [[c.key, c.label] as const] : []; })).entries()].sort((a,b) => a[1].localeCompare(b[1])),
    },
    facts: selected,
  };
  return {
    summary,
    legacyBreakdowns: () => {
      function group(key: (f: Fact) => string, model = false) {
        const groups = new Map<string, Fact[]>();
        for (const f of selected) {
          const keys = model
            ? [...new Set(f.models.map((m) => m.key))]
            : [key(f)];
          for (const k of keys) groups.set(k, [...(groups.get(k) ?? []), f]);
        }
        return [...groups]
          .map(([key, rows]) => ({
            key,
            label: model
              ? rows[0].models.find((m) => m.key === key)!.label
              : key,
            incomplete: !model && rows.some((f) => f.workflowIncomplete),
            ...stats(rows, model ? key : undefined),
          }))
          .sort(
            (a, b) => (a.efficiency ?? Infinity) - (b.efficiency ?? Infinity),
          );
      }
      const models = group((f) => f.id, true).filter(
          (m) => !filters.model || m.key === filters.model,
        ),
        workflows = group((f) => f.workflow);
      const heatmap = models.map((m) => ({
        key: m.key,
        label: m.label,
        cells: heatLabels.map((label) => ({
          bucket: label,
          ...stats(
            selected.filter(
              (f) =>
                f.models.some((x) => x.key === m.key) &&
                (label === "Unsized"
                  ? units(f) === null
                  : units(f) !== null && bucket(units(f)!, profile) === label),
            ),
            m.key,
          ),
        })),
      }));
      const workflow_heatmap = workflows.map((w) => ({
        key: w.key,
        label: w.label,
        cells: heatLabels.map((label) => ({
          bucket: label,
          ...stats(
            selected.filter(
              (f) =>
                f.workflow === w.key &&
                (label === "Unsized"
                  ? units(f) === null
                  : units(f) !== null && bucket(units(f)!, profile) === label),
            ),
          ),
        })),
      }));
      return { models, workflows, heatmap, workflow_heatmap };
    },
  };
}

/** Dashboard data excludes the retired charts retained by the public API. */
export function analyzeDashboard(
  snapshot: Snapshot,
  filters: Filters,
  profile = scoreProfileSchema.parse({}),
  now = Date.now(),
) {
  return prepareAnalysis(snapshot, filters, profile, now).summary;
}

/** Full version-one API response, including legacy comparison fields. */
export function analyze(
  snapshot: Snapshot,
  filters: Filters,
  profile = scoreProfileSchema.parse({}),
  now = Date.now(),
) {
  const analysis = prepareAnalysis(snapshot, filters, profile, now);
  return { ...analysis.summary, ...analysis.legacyBreakdowns() };
}
export function configuredProfile() {
  return scoreProfileSchema.parse(deliveryConfig().efficiency ?? {});
}
