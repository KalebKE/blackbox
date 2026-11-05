# Live assessor calibration pilot

Three models × six public Vite pull requests × three trials. Two conditions were tested: the production assessor with autonomous read-only tools, and a fixed-evidence control supplying identical complete available PR patches and linked issues. The control uses JSON-object output mode and a rubric schema with no example hour values. Its results must not be pooled with the production rubric.

## Fixed-evidence results

| Model | Schema valid | No missing context flagged | Scope repeat agreement | Reasoning repeat agreement | Median within-task hours CV | API estimate |
|---|---:|---:|---:|---:|---:|---:|
| Qwen/Qwen3-Coder-480B-A35B-Instruct | 18/18 | 1/18 | 100% | 100% | 0% | $0.032 |
| deepseek-ai/DeepSeek-V3.2 | 18/18 | 0/18 | 61% | 67% | 22% | $0.018 |
| meta-llama/Llama-3.3-70B-Instruct-Turbo | 17/18 | 1/18 | 81% | 75% | 0% | $0.007 |

Scope/reasoning agreement compares pairs of schema-valid repeats for each PR. Hours CV is population standard deviation / mean within each PR, then the median across PRs with at least two valid estimates. Lower means more repeatable. Estimates flagged with missing context remain provisional; they are included in these repeatability measurements and would not count as complete production assessments.

| PR | Task | Qwen3-Coder-480B-A35B-Instruct hours | DeepSeek-V3.2 hours | Llama-3.3-70B-Instruct-Turbo hours |
|---|---|---|---|---|
| [#23915](https://github.com/vitejs/vite/pull/23915) | fix(create-vite): include template files in package | 2, 2, 2 | 1, 1, 1 | 1, 1, 2 |
| [#23935](https://github.com/vitejs/vite/pull/23935) | fix: await overlapping plugin container close calls | 5, 5, 3 | 4, 3, 4 | 4, 4, 4 |
| [#23914](https://github.com/vitejs/vite/pull/23914) | fix(wasm): reject `.wasm` outside `server.fs` | 3, 3, 3 | 3, 1.5, 0.5 | failed, 4, 4 |
| [#23909](https://github.com/vitejs/vite/pull/23909) | fix(build): resolve dynamic imports with queries appended when collecting CSS dependencies | 6, 6, 5 | 2, 2, 2.5 | 4, 4, 4 |
| [#23877](https://github.com/vitejs/vite/pull/23877) | test: move the dynamic-import cases of optimize-deps to dynamic-import | 12, 12, 12 | 3, 4, 1 | 4, 4, 4 |
| [#23849](https://github.com/vitejs/vite/pull/23849) | fix(bundled-dev): reload when hmr cannot run an entry again | 12, 12, 12 | 6, 8, 3.5 | 12, 8, 12 |

## Findings from this run

- Qwen produced 18/18 schema-valid estimates with 100% scope and reasoning repeat agreement. Its estimates were stable but systematically higher than the pre-trial review ranges: only 1/18 central estimates landed inside those subjective ranges. It assigned 12 hours to the mechanical test relocation in all three trials.
- DeepSeek produced 18/18 schema-valid estimates, with 61% scope repeat agreement, 67% reasoning agreement, and 22% median within-task hours variation. 12/18 central estimates fell within the provisional review ranges. Its WASM estimates were 3, 1.5 and 0.5 hours, and HMR estimates were 6, 8 and 3.5 hours. It needs calibration before use as a stable point system.
- Llama produced 17/18 schema-valid estimates, 81% scope agreement and 75% reasoning agreement. It was inexpensive but made factual mistakes in its rationale, including claiming pnpm is used by npm. Review sample rationales, not just numeric scores.
- Only 2/54 controlled trials reported no missing information. Most missing-information entries were ordinary caveats about test results, broader context or verification. The current all-or-nothing missing-information gate conflates blocking evidence gaps with uncertainty. These estimates are provisional.
- The autonomous production harness completed only 9/54 trials across the three fully tested models: Qwen 5/18, Llama 4/18, DeepSeek 0/18. Required improvements are evidence coverage, a bounded investigation phase followed by forced finalization, strict schema output, and separating blocking gaps from ordinary uncertainty. The production assessor was not changed or activated by this experiment.
- Known-usage estimates across both conditions total **$0.710** before cache discounts. Six Kimi requests (three recorded timeouts and three interrupted pending calls) may have unknown charges. OpenRouter could not be evaluated with the saved credential because it returned HTTP 401.

I would use DeepSeek as the next calibration candidate, with a second assessor for disputed cases, rather than adopt any model as the scoring authority yet. A small independently labeled set from the user's own repositories is the next useful accuracy test. Scope categories also need concrete examples and operational definitions; consistency within one model does not imply agreement between models.

## Interpretation and limits

- This is a small calibration pilot on one repository, not a general model leaderboard. Public task familiarity and provider routing can affect results. Sampling uses provider defaults; no fixed seed.
- Accuracy in human hours is not established: there are no timed human baselines. A provisional code-review reference was recorded before model outputs. Agreement with it is a sanity check, not independent accuracy evidence.
- The intended task ladder includes a one-line packaging fix, lifecycle concurrency fix, filesystem access guard, CSS import normalization, a 24-file test relocation, and module-graph/HMR behavior. File/line counts are not used as value weights.
- Production trials use eight tool turns, 4,096 output tokens and a 180-second deadline. The fixed control uses 4,096 output tokens and a 90-second deadline, with no retrieval tools. The conditions differ in evidence access, response formatting and numeric anchoring, so any improvement cannot be attributed to one factor alone.
- OpenRouter key validation and six trial requests returned HTTP 401. DeepSeek was tested via DeepInfra instead. Kimi K2.5 timed out on three recorded trials of the first PR; remaining trials were stopped. Three later pending Kimi requests were cancelled and may have unknown billed usage.
- Costs are standard catalog token-rate estimates including failed-call usage when returned. They exclude cache discounts and are not invoice totals; interrupted/time-limited requests may have unknown charges.

## Autonomous-tool condition

See the companion [autonomous-tool report](assessor-pilot-autonomous-2026-11-03.md) for schema, inspection and tool-budget failures. Raw inputs, response traces, review reference and isolated SQLite ledgers remain in the local experiment folder. None of the sample PRs were imported into personal delivery metrics.

## Reproduce

`npx tsx scripts/assessor-pilot.ts --manifest MANIFEST.json --out OUTPUT_DIR` freezes GitHub inputs and runs autonomous trials. `--prepare` only freezes inputs. `npx tsx scripts/assessor-fixed-pilot.ts OUTPUT_DIR` runs the fixed control using the saved manifests. Both require provider keys in the environment; the first also uses the current GitHub CLI authentication. Reports: `python3 scripts/assessor-pilot-report.py OUTPUT_DIR` and `python3 scripts/assessor-fixed-report.py OUTPUT_DIR`.

Frozen manifests and catalogs are required to reproduce this model/rate selection. Resume skips recorded trials. A fresh output directory produces new trials. The fixed runner currently reads the pilot and fallback manifests and has a separate $1 estimated-cost ceiling.
