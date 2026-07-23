import { judgeConfig } from "../../lib/config";
import { defaultJudgeClient, defaultRepoRootOf, runJudge } from "../../lib/judge";
import { argValue, hasFlag } from "../args";

/**
 * LLM-as-judge over recent deliveries (offline, cached, explicit spend).
 *
 *   blackbox judge                          # 30d window, limit 200
 *   blackbox judge --window all --limit 50
 *   blackbox judge --model my-judge --force
 *
 * Verdicts cache per commit; the calibration report (judge vs the rework
 * verifier) gates any dashboard surfacing — per arXiv 2508.05469, judge
 * scores are not trusted until they agree with ground truth.
 */
export async function run(argv: string[]): Promise<number> {
  const windowArg = argValue(argv, "--window");
  const window = windowArg === "all" ? ("all" as const) : parseInt(windowArg ?? "30", 10) || 30;
  const limit = parseInt(argValue(argv, "--limit") ?? "200", 10) || 200;
  const model = argValue(argv, "--model") ?? judgeConfig().model;
  const force = hasFlag(argv, "--force");

  const started = Date.now();
  const result = await runJudge({
    window,
    limit,
    force,
    client: defaultJudgeClient(model),
    repoRootOf: defaultRepoRootOf(),
  });

  console.log(
    `judged ${result.judged}, skipped ${result.skipped} (no repo/patch), failed ${result.failed} — ${((Date.now() - started) / 1000).toFixed(1)}s\n`,
  );
  const c = result.calibration;
  console.log(`calibration over ${c.n} judged units:`);
  console.log("  judged complexity by SP bucket (heuristic check):");
  for (const bucket of ["XS", "S", "M", "L/XL", "?"]) {
    const agg = c.complexityBySp[bucket];
    if (agg) console.log(`    ${bucket.padEnd(4)} mean ${agg.mean.toFixed(2)} (n=${agg.n})`);
  }
  console.log("  judged quality vs the rework verifier (agreement gate):");
  console.log(
    `    reworked units: mean quality ${c.qualityReworked.mean.toFixed(2)} (n=${c.qualityReworked.n})`,
  );
  console.log(
    `    clean units:    mean quality ${c.qualityClean.mean.toFixed(2)} (n=${c.qualityClean.n})`,
  );
  if (c.qualityReworked.n >= 10 && c.qualityClean.n >= 10) {
    const gap = c.qualityClean.mean - c.qualityReworked.mean;
    console.log(
      gap > 0.3
        ? `    ✓ judge agrees with the verifier (clean scores ${gap.toFixed(2)} higher) — candidate for dashboard surfacing`
        : `    ✗ weak/no agreement (gap ${gap.toFixed(2)}) — keep judge scores off the dashboard`,
    );
  } else {
    console.log("    (need ≥10 judged units on each side for the agreement gate)");
  }
  return 0;
}
