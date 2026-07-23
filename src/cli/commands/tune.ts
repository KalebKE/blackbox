import fs from "node:fs";
import path from "node:path";
import { withStore } from "../../lib/store";
import { hasLadderKeys, pointsConfig, pointsConfigPath } from "../../lib/points";
import { pointsSection } from "../../lib/config";
import { renderYaml, tunePoints, type TuneSample } from "../../lib/points-tune";
import { hasFlag } from "../args";

/**
 * Fit the diff-size pointing buckets against label-pointed work units
 * (formerly `npm run points:tune`).
 *
 *   blackbox tune            # dry-run fit report
 *   blackbox tune --write    # also write ~/.blackbox/points.yaml
 */
export async function run(argv: string[]): Promise<number> {
  const write = hasFlag(argv, "--write");

  const samples: TuneSample[] = withStore((db) => {
    const rows = db
      .prepare(
        `SELECT points, diff_stats_json AS diff FROM work_units
         WHERE points_method = 'label' AND diff_stats_json IS NOT NULL AND points > 0`,
      )
      .all() as { points: number; diff: string }[];

    return rows.flatMap((r) => {
      try {
        const d = JSON.parse(r.diff) as {
          files_changed?: number;
          insertions?: number;
          deletions?: number;
        };
        const files = d.files_changed ?? 0;
        const lines = (d.insertions ?? 0) + (d.deletions ?? 0);
        if (files <= 0 && lines <= 0) return [];
        return [{ points: r.points, files, lines }];
      } catch {
        return [];
      }
    });
  });

  if (samples.length < 20) {
    console.error(
      `only ${samples.length} usable label+diff samples — not enough to tune (need ≥20)`,
    );
    return 1;
  }

  const result = tunePoints(samples, pointsConfig());

  console.log(`tune — ${result.n} samples (label truth × diff input)\n`);
  for (const [dim, fit] of [
    ["files", result.files],
    ["lines", result.lines],
  ] as const) {
    console.log(`${dim}:`);
    for (const c of fit.classes) {
      console.log(`  ${c.points} SP: n=${c.n}, median ${dim}=${c.median}`);
    }
    console.log(`  buckets: ${JSON.stringify(fit.buckets)} (else → ${fit.max_bucket})`);
    for (const w of fit.warnings) console.log(`  ⚠ ${w}`);
    console.log();
  }
  console.log(
    `fit vs label truth: exact ${(result.evaluation.tuned.exact * 100).toFixed(1)}% ` +
      `(current config: ${(result.evaluation.current.exact * 100).toFixed(1)}%), ` +
      `MAE ${result.evaluation.tuned.mae.toFixed(2)} (current: ${result.evaluation.current.mae.toFixed(2)})`,
  );

  if (write) {
    const p = pointsConfigPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, renderYaml(result, new Date().toISOString()));
    console.log(`\nwrote ${p}`);
    if (hasLadderKeys(pointsSection()) && process.env.BLACKBOX_POINTS === undefined) {
      console.warn(
        `⚠ config.yaml has a points: section that SHADOWS ${p} — remove it (or move the tuned values into it) for the tuned buckets to take effect`,
      );
    }
  } else {
    console.log(`\ndry run — pass --write to emit ${pointsConfigPath()}`);
  }
  return 0;
}
