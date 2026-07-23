import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fitDimension, renderYaml, tunePoints, type TuneSample } from "@/lib/points-tune";
import { clearPointsCache, pointsConfig, DEFAULT_POINTS_CONFIG } from "@/lib/points";

afterEach(() => {
  delete process.env.BLACKBOX_POINTS;
  clearPointsCache();
});

// Synthetic population with clean class separation.
function population(): TuneSample[] {
  const out: TuneSample[] = [];
  const spec: [number, number, number][] = [
    // [points, center files, center lines]
    [1, 1, 20],
    [2, 4, 150],
    [3, 8, 400],
    [5, 15, 1200],
    [8, 30, 4000],
  ];
  for (const [points, files, lines] of spec) {
    for (let i = -2; i <= 2; i++) {
      out.push({ points, files: files + i, lines: lines + i * 10 });
    }
  }
  return out;
}

describe("fitDimension", () => {
  it("recovers monotone thresholds from separated classes", () => {
    const fit = fitDimension(population().map((s) => ({ value: s.files, points: s.points })));
    expect(fit.warnings).toEqual([]);
    expect(fit.max_bucket).toBe(8);
    // Thresholds strictly ascending, points non-decreasing.
    for (let i = 1; i < fit.buckets.length; i++) {
      expect(fit.buckets[i][0]).toBeGreaterThan(fit.buckets[i - 1][0]);
      expect(fit.buckets[i][1]).toBeGreaterThanOrEqual(fit.buckets[i - 1][1]);
    }
    // Midpoint of medians 1 and 4 = 2 for the first boundary.
    expect(fit.buckets[0]).toEqual([2, 1]);
  });

  it("merges inverted classes with a warning", () => {
    const samples = [
      ...[10, 11, 12].map((v) => ({ value: v, points: 2 })),
      // "3 SP" class with SMALLER diffs than the 2 SP class → inverted.
      ...[3, 4, 5].map((v) => ({ value: v, points: 3 })),
      ...[50, 60, 70].map((v) => ({ value: v, points: 5 })),
    ];
    const fit = fitDimension(samples);
    expect(fit.warnings.length).toBeGreaterThan(0);
    expect(fit.classes.map((c) => c.points)).toEqual([2, 5]);
  });
});

describe("tunePoints", () => {
  it("tuned config beats or matches the default on its own training set", () => {
    const result = tunePoints(population());
    expect(result.evaluation.tuned.mae).toBeLessThanOrEqual(result.evaluation.current.mae);
    expect(result.evaluation.tuned.exact).toBeGreaterThan(0.9);
    expect(result.config.effort_labels).toEqual(DEFAULT_POINTS_CONFIG.effort_labels);
  });

  it("rendered yaml round-trips through the config loader", () => {
    const result = tunePoints(population());
    const yaml = renderYaml(result, "2026-07-22T00:00:00Z");

    const p = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "tune-")), "points.yaml");
    fs.writeFileSync(p, yaml);
    process.env.BLACKBOX_POINTS = p;
    clearPointsCache();

    const loaded = pointsConfig();
    expect(loaded).toEqual(result.config); // valid, not defaults
    expect(loaded.files_buckets).not.toEqual(DEFAULT_POINTS_CONFIG.files_buckets);
  });
});
