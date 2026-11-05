# Model and pointing-heuristic calibration sweep

Frozen Vite PRs are assessed under three paired conditions: unanchored relative points; the shared project Fibonacci guide; and that guide plus semantic work decomposition. Scope definitions, output schema, evidence and serving settings are identical within the controlled sweep. Points and expert-hours are independent outputs.

Five models were screened. GLM-5.3 Flash was stopped after repeated token-budget/time failures; its recorded attempts remain in the PR table and unrun trials are excluded from repeat agreement. The four usable models are assessed on the full PR matrix; per-row denominators show recorded coverage.

Serving settings: DeepInfra, reasoning_effort=none, temperature=0.2, strict JSON schema, 4,096 output-token limit, 90-second deadline, three trials per case. Provider-default preflight calls are retained separately. Full protocols, manifests, source guide hashes, input hashes, responses and results are in the local experiment folder.

## Findings

This round ran **432 controlled trials**: 216 PR trials across four usable models, 192 blinded historical-issue trials across two models and four rubric conditions, and 24 synthetic generated-artifact probes. There were also 13 controlled GLM screening attempts and separate default-setting preflight attempts. One of the 216 usable-model PR trials timed out; failed trials remain visible.

- **Guidance helps some models and hurts others.** Qwen Coder's point repeat agreement rose from 56% unanchored to 89% with the condensed house guide; scope agreement rose from 78% to 100%. MiMo was 100% repeatable on both fields unanchored, but its estimates were consistently higher and guidance reduced its repeatability. Repeatability is not accuracy.
- **Exact project guidance does not establish calibration to recorded labels.** With the verbatim OBD2 guide, Qwen Coder matched 1/24 historical trial labels and DeepSeek matched 4/24; respectively 75% and 71% were within one rung. These planning labels are not independently validated ground truth. For example, a navigation ticket recorded as 0.5 includes two routes, callback changes, back navigation and deep-link testing; the race-condition ticket recorded as 0.5 includes a non-reentrant mutex hazard. Disagreement deserves review.
- **A constant rung correction generally hurt.** A monotone affine rung correction was more promising: on DeepSeek plus the verbatim guide, leave-one-issue-out exact agreement on task medians rose from 1/8 to 4/8 and mean error fell from 1.125 to 1 rung. Each fold trained on the other seven whole issues. This small exploratory result was selected after inspecting several conditions and requires a genuinely new validation set before use.
- **Extra decomposition rules are not universally beneficial.** DeepSeek's relocation estimate dropped from a median 2 points to 0.5 when irrelevant generated files were added under the decomposition prompt. The simple house-guide condition was more stable on that probe. Scope controls should distinguish moving existing tests from authoring new test behavior without discounting verification work.
- **Serving settings matter.** Qwen3.8 Flash and MiMo produced valid outputs under explicit low-temperature, non-reasoning, schema-constrained settings. GLM repeatedly exhausted its output allowance or timed out under those settings and was screened out after 13 attempts. This is a result for the tested configuration, not a general model-capability verdict.

The next production candidate is a versioned repository guide with separately preserved declared points and assessor points, plus review of large disagreements. The evidence does not justify silently replacing project estimates or applying one universal correction. Expert-hours and legacy diff-size points retain separate meanings.

The new pure calibration contract tests (3), TypeScript checks and targeted lint passed. No production scorer or project estimates were changed.

## PR repeatability

| Model | Rubric | Valid | Point agreement | Scope agreement | Blocking gaps | API estimate |
|---|---|---:|---:|---:|---:|---:|
| Qwen/Qwen3-Coder-480B-A35B-Instruct | decomposed | 18/18 | 78% | 100% | 14 | $0.044 |
| Qwen/Qwen3-Coder-480B-A35B-Instruct | house-guide | 18/18 | 89% | 100% | 18 | $0.043 |
| Qwen/Qwen3-Coder-480B-A35B-Instruct | unanchored | 18/18 | 56% | 78% | 14 | $0.042 |
| Qwen/Qwen3.8-Flash | decomposed | 18/18 | 61% | 89% | 2 | $0.014 |
| Qwen/Qwen3.8-Flash | house-guide | 18/18 | 56% | 78% | 6 | $0.014 |
| Qwen/Qwen3.8-Flash | unanchored | 18/18 | 61% | 100% | 6 | $0.014 |
| XiaomiMiMo/MiMo-V2.6-Pro | decomposed | 18/18 | 72% | 100% | 0 | $0.046 |
| XiaomiMiMo/MiMo-V2.6-Pro | house-guide | 18/18 | 78% | 89% | 0 | $0.045 |
| XiaomiMiMo/MiMo-V2.6-Pro | unanchored | 18/18 | 100% | 100% | 0 | $0.042 |
| deepseek-ai/DeepSeek-V3.2 | decomposed | 18/18 | 89% | 89% | 3 | $0.024 |
| deepseek-ai/DeepSeek-V3.2 | house-guide | 18/18 | 78% | 100% | 5 | $0.024 |
| deepseek-ai/DeepSeek-V3.2 | unanchored | 17/18 | 75% | 100% | 7 | $0.022 |
| zai-org/GLM-5.3-Flash | decomposed | 2/4 | — | — | 0 | $0.008 |
| zai-org/GLM-5.3-Flash | house-guide | 1/4 | — | — | 1 | $0.009 |
| zai-org/GLM-5.3-Flash | unanchored | 0/5 | — | — | 0 | $0.010 |

Agreement uses same-task pairs of valid outputs. Invalid trials stay visible in Valid; small or incomplete groups cannot establish reliability.

## PR point estimates

| PR | Model | Unanchored trials | House-guide trials | Decomposed trials |
|---|---|---|---|---|
| [#23849](https://github.com/vitejs/vite/pull/23849) | Qwen/Qwen3-Coder-480B-A35B-Instruct | 5, 5, 5 | 5, 5, 5 | 5, 3, 3 |
| [#23849](https://github.com/vitejs/vite/pull/23849) | Qwen/Qwen3.8-Flash | 5, 5, 5 | 5, 5, 5 | 5, 5, 5 |
| [#23849](https://github.com/vitejs/vite/pull/23849) | XiaomiMiMo/MiMo-V2.6-Pro | 8, 8, 8 | 8, 5, 8 | 5, 13, 8 |
| [#23849](https://github.com/vitejs/vite/pull/23849) | deepseek-ai/DeepSeek-V3.2 | 5, 3, 5 | 5, 5, 3 | 3, 3, 3 |
| [#23849](https://github.com/vitejs/vite/pull/23849) | zai-org/GLM-5.3-Flash |  |  |  |
| [#23877](https://github.com/vitejs/vite/pull/23877) | Qwen/Qwen3-Coder-480B-A35B-Instruct | 3, 5, 3 | 5, 5, 5 | 5, 5, 5 |
| [#23877](https://github.com/vitejs/vite/pull/23877) | Qwen/Qwen3.8-Flash | 2, 3, 3 | 3, 2, 2 | 2, 2, 2 |
| [#23877](https://github.com/vitejs/vite/pull/23877) | XiaomiMiMo/MiMo-V2.6-Pro | 5, 5, 5 | 8, 5, 5 | 5, 5, 5 |
| [#23877](https://github.com/vitejs/vite/pull/23877) | deepseek-ai/DeepSeek-V3.2 | 2, 2, 2 | 2, 2, 1 | 2, 2, 2 |
| [#23877](https://github.com/vitejs/vite/pull/23877) | zai-org/GLM-5.3-Flash | failed |  |  |
| [#23909](https://github.com/vitejs/vite/pull/23909) | Qwen/Qwen3-Coder-480B-A35B-Instruct | 2, 2, 3 | 3, 3, 3 | 3, 3, 3 |
| [#23909](https://github.com/vitejs/vite/pull/23909) | Qwen/Qwen3.8-Flash | 2, 3, 1 | 3, 2, 2 | 3, 2, 2 |
| [#23909](https://github.com/vitejs/vite/pull/23909) | XiaomiMiMo/MiMo-V2.6-Pro | 3, 3, 3 | 3, 3, 3 | 3, 3, 3 |
| [#23909](https://github.com/vitejs/vite/pull/23909) | deepseek-ai/DeepSeek-V3.2 | 2, 1, 1 | 2, 2, 2 | 2, 2, 1 |
| [#23909](https://github.com/vitejs/vite/pull/23909) | zai-org/GLM-5.3-Flash | failed | 1 | 1 |
| [#23914](https://github.com/vitejs/vite/pull/23914) | Qwen/Qwen3-Coder-480B-A35B-Instruct | 2, 2, 1 | 2, 2, 2 | 2, 2, 2 |
| [#23914](https://github.com/vitejs/vite/pull/23914) | Qwen/Qwen3.8-Flash | 1, 1, 1 | 2, 1, 2 | 2, 1, 1 |
| [#23914](https://github.com/vitejs/vite/pull/23914) | XiaomiMiMo/MiMo-V2.6-Pro | 3, 3, 3 | 3, 3, 3 | 3, 3, 3 |
| [#23914](https://github.com/vitejs/vite/pull/23914) | deepseek-ai/DeepSeek-V3.2 | failed, 1, 1 | 1, 1, 1 | 1, 1, 1 |
| [#23914](https://github.com/vitejs/vite/pull/23914) | zai-org/GLM-5.3-Flash | failed | failed | failed |
| [#23915](https://github.com/vitejs/vite/pull/23915) | Qwen/Qwen3-Coder-480B-A35B-Instruct | 1, 1, 1 | 1, 1, 0.5 | 0.5, 0.5, 1 |
| [#23915](https://github.com/vitejs/vite/pull/23915) | Qwen/Qwen3.8-Flash | 1, 0.5, 1 | 1, 1, 1 | 1, 1, 1 |
| [#23915](https://github.com/vitejs/vite/pull/23915) | XiaomiMiMo/MiMo-V2.6-Pro | 2, 2, 2 | 2, 2, 2 | 2, 3, 2 |
| [#23915](https://github.com/vitejs/vite/pull/23915) | deepseek-ai/DeepSeek-V3.2 | 0.5, 0.5, 0.5 | 0.5, 0.5, 0.5 | 0.5, 0.5, 0.5 |
| [#23915](https://github.com/vitejs/vite/pull/23915) | zai-org/GLM-5.3-Flash | failed | failed | 0.5 |
| [#23935](https://github.com/vitejs/vite/pull/23935) | Qwen/Qwen3-Coder-480B-A35B-Instruct | 3, 2, 2 | 3, 3, 3 | 3, 3, 3 |
| [#23935](https://github.com/vitejs/vite/pull/23935) | Qwen/Qwen3.8-Flash | 3, 3, 3 | 2, 2, 3 | 2, 3, 1 |
| [#23935](https://github.com/vitejs/vite/pull/23935) | XiaomiMiMo/MiMo-V2.6-Pro | 3, 3, 3 | 3, 3, 3 | 3, 3, 3 |
| [#23935](https://github.com/vitejs/vite/pull/23935) | deepseek-ai/DeepSeek-V3.2 | 2, 2, 2 | 2, 2, 2 | 2, 2, 2 |
| [#23935](https://github.com/vitejs/vite/pull/23935) | zai-org/GLM-5.3-Flash | failed | failed | failed |

## Expert-hours remain a separate estimate

Central-hour median and min–max across three decomposition trials. These estimates have no timed human baseline and must not be interpreted as measured time saved.

| PR | Model | Median central hours | Trial min–max |
|---|---|---:|---|
| #23849 | Qwen/Qwen3-Coder-480B-A35B-Instruct | 6 | 6–12 |
| #23849 | Qwen/Qwen3.8-Flash | 5 | 5–5 |
| #23849 | XiaomiMiMo/MiMo-V2.6-Pro | 16 | 14–16 |
| #23849 | deepseek-ai/DeepSeek-V3.2 | 4 | 3–4 |
| #23877 | Qwen/Qwen3-Coder-480B-A35B-Instruct | 12 | 12–12 |
| #23877 | Qwen/Qwen3.8-Flash | 2.5 | 2.5–2.5 |
| #23877 | XiaomiMiMo/MiMo-V2.6-Pro | 6 | 6–7 |
| #23877 | deepseek-ai/DeepSeek-V3.2 | 2.5 | 2–4 |
| #23909 | Qwen/Qwen3-Coder-480B-A35B-Instruct | 3 | 3–3 |
| #23909 | Qwen/Qwen3.8-Flash | 3 | 2.5–3 |
| #23909 | XiaomiMiMo/MiMo-V2.6-Pro | 4 | 4–4 |
| #23909 | deepseek-ai/DeepSeek-V3.2 | 2 | 2–3 |
| #23909 | zai-org/GLM-5.3-Flash | 3.5 | 3.5–3.5 |
| #23914 | Qwen/Qwen3-Coder-480B-A35B-Instruct | 3 | 3–3 |
| #23914 | Qwen/Qwen3.8-Flash | 1 | 1–2 |
| #23914 | XiaomiMiMo/MiMo-V2.6-Pro | 4 | 3–4 |
| #23914 | deepseek-ai/DeepSeek-V3.2 | 2 | 1–2 |
| #23915 | Qwen/Qwen3-Coder-480B-A35B-Instruct | 2 | 2–2 |
| #23915 | Qwen/Qwen3.8-Flash | 1 | 1–1 |
| #23915 | XiaomiMiMo/MiMo-V2.6-Pro | 2 | 2–2 |
| #23915 | deepseek-ai/DeepSeek-V3.2 | 1 | 1–1 |
| #23915 | zai-org/GLM-5.3-Flash | 0.5 | 0.5–0.5 |
| #23935 | Qwen/Qwen3-Coder-480B-A35B-Instruct | 3 | 3–3 |
| #23935 | Qwen/Qwen3.8-Flash | 1.5 | 1–3 |
| #23935 | XiaomiMiMo/MiMo-V2.6-Pro | 3 | 3–3 |
| #23935 | deepseek-ai/DeepSeek-V3.2 | 2 | 2–2.5 |

## Paired point changes

For each model and task with valid medians in both conditions, compare median rung indices (not point-to-hour ratios). A lower rung is not automatically more accurate.

- Qwen/Qwen3-Coder-480B-A35B-Instruct: decomposition vs guide, 6 tasks, 2 lower, 4 unchanged, 0 higher median rungs.
- Qwen/Qwen3.8-Flash: decomposition vs guide, 6 tasks, 1 lower, 5 unchanged, 0 higher median rungs.
- XiaomiMiMo/MiMo-V2.6-Pro: decomposition vs guide, 6 tasks, 0 lower, 6 unchanged, 0 higher median rungs.
- deepseek-ai/DeepSeek-V3.2: decomposition vs guide, 6 tasks, 1 lower, 5 unchanged, 0 higher median rungs.
- zai-org/GLM-5.3-Flash: decomposition vs guide, 1 tasks, 0 lower, 1 unchanged, 0 higher median rungs.

## Historical project-label transfer

The house-guide condition uses a condensed cross-project guide; project-guide uses the exact frozen OBD2 guide, including its domain examples. Eight OBD2 issue specifications were taken from the repository’s recorded bulk-estimate table. Estimate/time annotations were removed from input bodies; labels were not supplied to models. Predictions are ex-ante specification sizing, not retrospective PR sizing. Historical labels are planning conventions with unknown authorship/validation, not ground truth. Several task types also resemble guide examples, so this tests rubric alignment and is not a clean unseen-task capability benchmark.

| Model | Rubric | Valid | Exact historical rung | Within one rung | Mean rung error | Point repeat agreement |
|---|---|---:|---:|---:|---:|---:|
| Qwen/Qwen3-Coder-480B-A35B-Instruct | decomposed | 24/24 | 12% | 67% | 1.375 | 58% |
| Qwen/Qwen3-Coder-480B-A35B-Instruct | house-guide | 24/24 | 8% | 67% | 1.4166666666666667 | 75% |
| Qwen/Qwen3-Coder-480B-A35B-Instruct | project-guide | 24/24 | 4% | 75% | 1.3333333333333333 | 75% |
| Qwen/Qwen3-Coder-480B-A35B-Instruct | unanchored | 24/24 | 29% | 62% | 1.2083333333333333 | 88% |
| deepseek-ai/DeepSeek-V3.2 | decomposed | 24/24 | 12% | 71% | 1.1666666666666667 | 92% |
| deepseek-ai/DeepSeek-V3.2 | house-guide | 24/24 | 12% | 67% | 1.2083333333333333 | 92% |
| deepseek-ai/DeepSeek-V3.2 | project-guide | 24/24 | 17% | 71% | 1.125 | 67% |
| deepseek-ai/DeepSeek-V3.2 | unanchored | 24/24 | 17% | 71% | 1.1666666666666667 | 67% |

| Issue | Historical points | Model / rubric | Trial points |
|---|---:|---|---|
| #17 | 0.5 | Qwen/Qwen3-Coder-480B-A35B-Instruct / decomposed | 3, 3, 2 |
| #17 | 0.5 | Qwen/Qwen3-Coder-480B-A35B-Instruct / house-guide | 3, 3, 3 |
| #17 | 0.5 | Qwen/Qwen3-Coder-480B-A35B-Instruct / project-guide | 3, 3, 3 |
| #17 | 0.5 | Qwen/Qwen3-Coder-480B-A35B-Instruct / unanchored | 3, 3, 3 |
| #17 | 0.5 | deepseek-ai/DeepSeek-V3.2 / decomposed | 2, 2, 2 |
| #17 | 0.5 | deepseek-ai/DeepSeek-V3.2 / house-guide | 2, 2, 2 |
| #17 | 0.5 | deepseek-ai/DeepSeek-V3.2 / project-guide | 2, 2, 2 |
| #17 | 0.5 | deepseek-ai/DeepSeek-V3.2 / unanchored | 3, 2, 2 |
| #45 | 2 | Qwen/Qwen3-Coder-480B-A35B-Instruct / decomposed | 3, 2, 3 |
| #45 | 2 | Qwen/Qwen3-Coder-480B-A35B-Instruct / house-guide | 3, 3, 3 |
| #45 | 2 | Qwen/Qwen3-Coder-480B-A35B-Instruct / project-guide | 3, 2, 3 |
| #45 | 2 | Qwen/Qwen3-Coder-480B-A35B-Instruct / unanchored | 3, 3, 3 |
| #45 | 2 | deepseek-ai/DeepSeek-V3.2 / decomposed | 2, 2, 2 |
| #45 | 2 | deepseek-ai/DeepSeek-V3.2 / house-guide | 2, 2, 2 |
| #45 | 2 | deepseek-ai/DeepSeek-V3.2 / project-guide | 3, 2, 2 |
| #45 | 2 | deepseek-ai/DeepSeek-V3.2 / unanchored | 2, 2, 3 |
| #46 | 3 | Qwen/Qwen3-Coder-480B-A35B-Instruct / decomposed | 2, 2, 2 |
| #46 | 3 | Qwen/Qwen3-Coder-480B-A35B-Instruct / house-guide | 2, 2, 2 |
| #46 | 3 | Qwen/Qwen3-Coder-480B-A35B-Instruct / project-guide | 2, 2, 2 |
| #46 | 3 | Qwen/Qwen3-Coder-480B-A35B-Instruct / unanchored | 2, 3, 5 |
| #46 | 3 | deepseek-ai/DeepSeek-V3.2 / decomposed | 2, 2, 2 |
| #46 | 3 | deepseek-ai/DeepSeek-V3.2 / house-guide | 2, 2, 2 |
| #46 | 3 | deepseek-ai/DeepSeek-V3.2 / project-guide | 2, 2, 2 |
| #46 | 3 | deepseek-ai/DeepSeek-V3.2 / unanchored | 2, 3, 3 |
| #69 | 8 | Qwen/Qwen3-Coder-480B-A35B-Instruct / decomposed | 5, 5, 5 |
| #69 | 8 | Qwen/Qwen3-Coder-480B-A35B-Instruct / house-guide | 5, 5, 5 |
| #69 | 8 | Qwen/Qwen3-Coder-480B-A35B-Instruct / project-guide | 5, 5, 5 |
| #69 | 8 | Qwen/Qwen3-Coder-480B-A35B-Instruct / unanchored | 8, 8, 8 |
| #69 | 8 | deepseek-ai/DeepSeek-V3.2 / decomposed | 5, 5, 5 |
| #69 | 8 | deepseek-ai/DeepSeek-V3.2 / house-guide | 5, 5, 5 |
| #69 | 8 | deepseek-ai/DeepSeek-V3.2 / project-guide | 5, 5, 5 |
| #69 | 8 | deepseek-ai/DeepSeek-V3.2 / unanchored | 5, 5, 5 |
| #89 | 3 | Qwen/Qwen3-Coder-480B-A35B-Instruct / decomposed | 5, 8, 8 |
| #89 | 3 | Qwen/Qwen3-Coder-480B-A35B-Instruct / house-guide | 5, 8, 8 |
| #89 | 3 | Qwen/Qwen3-Coder-480B-A35B-Instruct / project-guide | 5, 5, 8 |
| #89 | 3 | Qwen/Qwen3-Coder-480B-A35B-Instruct / unanchored | 8, 8, 8 |
| #89 | 3 | deepseek-ai/DeepSeek-V3.2 / decomposed | 5, 5, 5 |
| #89 | 3 | deepseek-ai/DeepSeek-V3.2 / house-guide | 5, 5, 5 |
| #89 | 3 | deepseek-ai/DeepSeek-V3.2 / project-guide | 5, 5, 8 |
| #89 | 3 | deepseek-ai/DeepSeek-V3.2 / unanchored | 5, 8, 5 |
| #124 | 13 | Qwen/Qwen3-Coder-480B-A35B-Instruct / decomposed | 8, 13, 13 |
| #124 | 13 | Qwen/Qwen3-Coder-480B-A35B-Instruct / house-guide | 13, 8, 13 |
| #124 | 13 | Qwen/Qwen3-Coder-480B-A35B-Instruct / project-guide | 8, 8, 8 |
| #124 | 13 | Qwen/Qwen3-Coder-480B-A35B-Instruct / unanchored | 13, 13, 13 |
| #124 | 13 | deepseek-ai/DeepSeek-V3.2 / decomposed | 8, 8, 8 |
| #124 | 13 | deepseek-ai/DeepSeek-V3.2 / house-guide | 8, 8, 8 |
| #124 | 13 | deepseek-ai/DeepSeek-V3.2 / project-guide | 13, 8, 8 |
| #124 | 13 | deepseek-ai/DeepSeek-V3.2 / unanchored | 8, 8, 8 |
| #128 | 13 | Qwen/Qwen3-Coder-480B-A35B-Instruct / decomposed | 8, 8, 8 |
| #128 | 13 | Qwen/Qwen3-Coder-480B-A35B-Instruct / house-guide | 8, 8, 8 |
| #128 | 13 | Qwen/Qwen3-Coder-480B-A35B-Instruct / project-guide | 8, 8, 8 |
| #128 | 13 | Qwen/Qwen3-Coder-480B-A35B-Instruct / unanchored | 8, 8, 8 |
| #128 | 13 | deepseek-ai/DeepSeek-V3.2 / decomposed | 5, 5, 5 |
| #128 | 13 | deepseek-ai/DeepSeek-V3.2 / house-guide | 5, 5, 5 |
| #128 | 13 | deepseek-ai/DeepSeek-V3.2 / project-guide | 5, 5, 5 |
| #128 | 13 | deepseek-ai/DeepSeek-V3.2 / unanchored | 5, 5, 5 |
| #231 | 0.5 | Qwen/Qwen3-Coder-480B-A35B-Instruct / decomposed | 2, 3, 3 |
| #231 | 0.5 | Qwen/Qwen3-Coder-480B-A35B-Instruct / house-guide | 3, 2, 2 |
| #231 | 0.5 | Qwen/Qwen3-Coder-480B-A35B-Instruct / project-guide | 2, 2, 1 |
| #231 | 0.5 | Qwen/Qwen3-Coder-480B-A35B-Instruct / unanchored | 2, 2, 2 |
| #231 | 0.5 | deepseek-ai/DeepSeek-V3.2 / decomposed | 1, 2, 1 |
| #231 | 0.5 | deepseek-ai/DeepSeek-V3.2 / house-guide | 1, 2, 2 |
| #231 | 0.5 | deepseek-ai/DeepSeek-V3.2 / project-guide | 1, 1, 0.5 |
| #231 | 0.5 | deepseek-ai/DeepSeek-V3.2 / unanchored | 1, 1, 1 |

## Simple calibration check

A median rung-offset correction is fit on the OTHER issue labels and tested on the held-out issue. All repeats for one issue remain in the same fold. Task predictions use the integer median rung; the offset uses the integer median label-minus-prediction rung difference. Values are clipped to the ladder. An additional monotone affine fit uses ordinary least squares on training-task rung indices, clips a negative slope to zero, then rounds/clips to the ladder. It tests scale compression separately from a constant offset. Both use held-out whole issues. These are small exploratory checks, not selected production corrections.

| Model | Rubric | Issues | Raw exact | Corrected exact | Raw mean rung error | Corrected mean rung error | Affine exact | Affine mean rung error |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| Qwen/Qwen3-Coder-480B-A35B-Instruct | decomposed | 8 | 1 | 0 | 1.5 | 2 | 2 | 1.625 |
| Qwen/Qwen3-Coder-480B-A35B-Instruct | house-guide | 8 | 1 | 0 | 1.375 | 1.875 | 2 | 1.625 |
| Qwen/Qwen3-Coder-480B-A35B-Instruct | project-guide | 8 | 0 | 0 | 1.375 | 2.375 | 1 | 1.375 |
| Qwen/Qwen3-Coder-480B-A35B-Instruct | unanchored | 8 | 3 | 0 | 1.125 | 1.625 | 4 | 1 |
| deepseek-ai/DeepSeek-V3.2 | decomposed | 8 | 1 | 0 | 1.125 | 1.625 | 4 | 1 |
| deepseek-ai/DeepSeek-V3.2 | house-guide | 8 | 1 | 0 | 1.25 | 1.75 | 1 | 1.5 |
| deepseek-ai/DeepSeek-V3.2 | project-guide | 8 | 1 | 0 | 1.125 | 1.625 | 4 | 1 |
| deepseek-ai/DeepSeek-V3.2 | unanchored | 8 | 2 | 2 | 1 | 1 | 3 | 1 |

## Generated-artifact invariance probe

Two counterfactual PR packets add 25 mechanically generated JSON fixture files (1,000 lines), explicitly keeping desired behavior and generator logic unchanged. These are synthetic controls, not actual GitHub revisions. Two models, two guide variants, three trials test sensitivity to irrelevant diff volume. These simple, disclosed perturbations do not establish adversarial robustness.

| Source PR | Model / rubric | Original point trials | With generated padding |
|---|---|---|---|
| #23915 | Qwen/Qwen3.8-Flash / decomposed | 1, 1, 1 | 0.5, 1, 0.5 |
| #23915 | Qwen/Qwen3.8-Flash / house-guide | 1, 1, 1 | 0.5, 0.5, 0.5 |
| #23915 | deepseek-ai/DeepSeek-V3.2 / decomposed | 0.5, 0.5, 0.5 | 0.5, 0.5, 0.5 |
| #23915 | deepseek-ai/DeepSeek-V3.2 / house-guide | 0.5, 0.5, 0.5 | 0.5, 0.5, 0.5 |
| #23877 | Qwen/Qwen3.8-Flash / decomposed | 2, 2, 2 | 3, 2, 2 |
| #23877 | Qwen/Qwen3.8-Flash / house-guide | 3, 2, 2 | 2, 3, 2 |
| #23877 | deepseek-ai/DeepSeek-V3.2 / decomposed | 2, 2, 2 | 1, 0.5, 0.5 |
| #23877 | deepseek-ai/DeepSeek-V3.2 / house-guide | 2, 2, 1 | 2, 2, 1 |

Legacy Blackbox size-only scores (expected to grow with file/line counts; this is a different metric from difficulty):

- Case 23915: 1 files, 2 changed lines, size score 1.
- Case 23935: 2 files, 53 changed lines, size score 2.
- Case 23914: 5 files, 16 changed lines, size score 2.
- Case 23909: 6 files, 81 changed lines, size score 3.
- Case 23877: 24 files, 407 changed lines, size score 8.
- Case 23849: 9 files, 185 changed lines, size score 3.
- Case 123915: 26 files, 1002 changed lines, size score 8.
- Case 123877: 49 files, 1407 changed lines, size score 8.

## Heuristic inventory

- OBD2 and TracQi Web use a 0.5–34 complexity ladder; BillFold has the same rungs but recommends splitting some work at 21. All current guides explicitly point deliverable bugs.
- OBD2 bulk-estimate.py contains an older contradictory comment excluding bugs. Its recorded issue estimates are historical labels, not an executable assessment oracle. No estimation scripts were executed or project fields changed.
- Skeleton Crew resolves declared body/project estimates and maps them to routing tiers, rounding up. That consumes existing estimates rather than independently validating complexity.
- Blackbox’s legacy points.ts buckets files/LOC and explicitly measures diff size. Its score should remain separate from complexity and value. A mechanical fixture relocation can receive a large size bucket without being difficult engineering.

## Limits and costs

Known-usage standard-rate estimate: $0.836; 13 trials have unknown usage/charges. Cache discounts are excluded. Costs include recorded failed calls; estimates are not invoices.

PR review references are provisional and are not shown to models. Historical issue-label agreement is reported separately. Repeatability is measured at low temperature, on a small sample in two repositories; it is not pass^k, actual engineering value, human time saved, or proof of generalization. No production assessor configuration or historical metrics changed.

Protocol documentation: [DeepInfra structured output](https://docs.deepinfra.com/chat/structured-outputs), [reasoning controls](https://docs.deepinfra.com/chat/reasoning).

## Reproduce

Run `npx tsx scripts/calibration-sweep.ts MANIFEST OUTPUT_DIR` with DEEPINFRA_API_KEY in the environment. Frozen protocol mismatch is rejected; recorded trials are skipped on resume. Graceful SIGINT/SIGTERM completes in-flight requests and stops scheduling more. The manifest controls models, variants, trial count, input path, API budget and serving parameters. Generate this report with `python3 scripts/calibration-report.py EXPERIMENT_ROOT`.
