import {
  DEFAULT_POINTS_CONFIG,
  estimated,
  type Bucket,
  type PointsConfig,
} from "./points";

/**
 * Offline tuner for the diff-size pointing heuristic.
 *
 * Training set: work units where BOTH truth and input are known — crew units
 * pointed by effort label (`points_method='label'`) that also carry diff
 * stats. Label points = truth; {files, lines} = input.
 *
 * Fit, per dimension: median input value per point class, classes sorted by
 * points; the threshold between adjacent classes is the midpoint of their
 * medians. Monotonicity is enforced by construction — classes whose medians
 * invert are MERGED (keeping the lower point value, with a warning), so the
 * emitted config always passes the loader's validation.
 *
 * Deliberately offline: `npm run points:tune` reports the fit;`--write`
 * emits the yaml. Points never drift on their own.
 */

export interface TuneSample {
  points: number;
  files: number;
  lines: number;
}

export interface DimensionFit {
  buckets: Bucket[];
  max_bucket: number;
  classes: { points: number; n: number; median: number }[];
  warnings: string[];
}

export interface TuneResult {
  config: PointsConfig;
  files: DimensionFit;
  lines: DimensionFit;
  n: number;
  evaluation: {
    current: { exact: number; mae: number };
    tuned: { exact: number; mae: number };
  };
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export function fitDimension(samples: { value: number; points: number }[]): DimensionFit {
  const warnings: string[] = [];

  const byPoints = new Map<number, number[]>();
  for (const s of samples) {
    const list = byPoints.get(s.points) ?? [];
    list.push(s.value);
    byPoints.set(s.points, list);
  }

  const classes = [...byPoints.entries()]
    .map(([points, values]) => ({ points, n: values.length, median: median(values), values }))
    .sort((a, b) => a.points - b.points);

  // Merge classes whose medians invert (a "bigger" class with smaller diffs) —
  // keep the LOWER point value so the estimate stays conservative.
  let merged = true;
  while (merged) {
    merged = false;
    for (let i = 1; i < classes.length; i++) {
      if (classes[i].median <= classes[i - 1].median) {
        warnings.push(
          `classes ${classes[i - 1].points} and ${classes[i].points} SP have inverted medians ` +
            `(${classes[i - 1].median} vs ${classes[i].median}) — merged into ${classes[i - 1].points} SP`,
        );
        const values = [...classes[i - 1].values, ...classes[i].values];
        classes.splice(i - 1, 2, {
          points: classes[i - 1].points,
          n: values.length,
          median: median(values),
          values,
        });
        merged = true;
        break;
      }
    }
  }

  // Threshold between adjacent classes = midpoint of medians; every class but
  // the last becomes a bucket, the last becomes the escape hatch.
  const buckets: Bucket[] = [];
  for (let i = 0; i < classes.length - 1; i++) {
    let threshold = Math.floor((classes[i].median + classes[i + 1].median) / 2);
    const prev = buckets[buckets.length - 1];
    if (prev && threshold <= prev[0]) threshold = prev[0] + 1; // keep strictly ascending
    buckets.push([threshold, classes[i].points]);
  }
  const max_bucket = classes.length > 0 ? classes[classes.length - 1].points : 8;

  return {
    buckets,
    max_bucket,
    classes: classes.map(({ points, n, median: m }) => ({ points, n, median: m })),
    warnings,
  };
}

export function tunePoints(
  samples: TuneSample[],
  base: PointsConfig = DEFAULT_POINTS_CONFIG,
): TuneResult {
  const filesFit = fitDimension(samples.map((s) => ({ value: s.files, points: s.points })));
  const linesFit = fitDimension(samples.map((s) => ({ value: s.lines, points: s.points })));

  const config: PointsConfig = {
    effort_labels: base.effort_labels,
    files_buckets: filesFit.buckets,
    lines_buckets: linesFit.buckets,
    max_bucket: Math.max(filesFit.max_bucket, linesFit.max_bucket),
  };

  return {
    config,
    files: filesFit,
    lines: linesFit,
    n: samples.length,
    evaluation: {
      current: evaluate(samples, base),
      tuned: evaluate(samples, config),
    },
  };
}

export function evaluate(
  samples: TuneSample[],
  config: PointsConfig,
): { exact: number; mae: number } {
  if (samples.length === 0) return { exact: 0, mae: 0 };
  let exact = 0;
  let err = 0;
  for (const s of samples) {
    const r = estimated(
      { files_changed: s.files, insertions: s.lines, deletions: 0 },
      config,
    );
    const est = r?.points ?? 0;
    if (est === s.points) exact += 1;
    err += Math.abs(est - s.points);
  }
  return { exact: exact / samples.length, mae: err / samples.length };
}

/** Render the tuned config as points.yaml with a provenance header. */
export function renderYaml(result: TuneResult, tunedAt: string): string {
  const b = (buckets: Bucket[]) =>
    `[${buckets.map(([m, p]) => `[${m}, ${p}]`).join(", ")}]`;
  const labels = Object.entries(result.config.effort_labels)
    .map(([k, v]) => `${k}: ${v}`)
    .join(", ");

  return `# Generated by \`npm run points:tune --write\` on ${tunedAt}
# Fit against ${result.n} label-pointed work units with diff stats.
# exact match: ${(result.evaluation.tuned.exact * 100).toFixed(1)}% (was ${(result.evaluation.current.exact * 100).toFixed(1)}%), MAE ${result.evaluation.tuned.mae.toFixed(2)} (was ${result.evaluation.current.mae.toFixed(2)})
effort_labels: {${labels}}
files_buckets: ${b(result.config.files_buckets)}
lines_buckets: ${b(result.config.lines_buckets)}
max_bucket: ${result.config.max_bucket}
`;
}
