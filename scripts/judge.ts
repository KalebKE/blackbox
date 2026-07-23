/**
 * LLM-as-judge over recent deliveries (offline, cached, explicit spend).
 *
 *   npm run judge                        # 30d window, limit 200
 *   npm run judge -- --window all --limit 50
 *   npm run judge -- --model gemini-2.5-flash --force
 *
 * Verdicts cache per commit; the calibration report (judge vs the rework
 * verifier) gates any dashboard surfacing — per arXiv 2508.05469, judge
 * scores are not trusted until they agree with ground truth.
 */

import { defaultJudgeClient, defaultRepoRootOf, runJudge } from "../src/lib/judge";

function argValue(flag: string): string | null {
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : null;
}

const windowArg = argValue("--window");
const window = windowArg === "all" ? ("all" as const) : parseInt(windowArg ?? "30", 10) || 30;
const limit = parseInt(argValue("--limit") ?? "200", 10) || 200;
const model = argValue("--model") ?? "gemini-flash";
const force = process.argv.includes("--force");

const started = Date.now();
runJudge({
  window,
  limit,
  force,
  client: defaultJudgeClient(model),
  repoRootOf: defaultRepoRootOf(),
}).then((result) => {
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
});
