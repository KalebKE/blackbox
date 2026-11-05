# Assessor sizing pilot

Six public Vite PRs, three independent trials per model, frozen base/head revisions, expert-hours-v1 rubric. Each trial has an 8-turn / 4,096-output-token / 180-second limit. Default provider sampling and routing apply; no fixed seed. Inputs, traces, immutable assessments, manifests and a pre-trial review reference are retained locally.

This measures repeatability and schema/tool compliance. The review reference is a provisional Codex code review, not measured human work or independent ground truth. Agreement does not establish accuracy. Trials are observational and public benchmark familiarity/contamination is possible.

| Model | Valid | Tasks with 3 valid trials | Scope agreement¹ | Reasoning agreement¹ | Median hours CV² | Estimated API cost³ |
|---|---:|---:|---:|---:|---:|---:|
| Qwen/Qwen3-Coder-480B-A35B-Instruct (deepinfra) | 5/18 | 0/6 | 100% | 100% | 0% | $0.380 |
| deepseek-ai/DeepSeek-V3.2 (deepinfra) | 0/18 | 0/6 | — | — | — | $0.268 |
| meta-llama/Llama-3.3-70B-Instruct-Turbo (deepinfra) | 4/18 | 0/6 | 0% | 50% | 17% | $0.005 |
| moonshotai/Kimi-K2.5 (deepinfra) | 0/3 | 0/6 | — | — | — | $0.000 |
| deepseek/deepseek-v3.2 (openrouter) | 0/6 | 0/6 | — | — | — | $0.000 |

¹ Pairwise agreement among valid repeats on the same PR; missing/invalid trials are excluded here and included in the Valid column. ² Population standard deviation / mean within each PR with at least two valid trials, then median across PRs; lower is more repeatable. ³ Standard token-rate estimates at catalog prices, with all failed-call usage included when available; cache discounts excluded. Authentication failures are not charged. Timeouts may have unknown billed usage.

| PR and task | Pre-trial review range | Model | Valid trial hours | Scope labels |
|---|---|---|---|---|
| [#23915](https://github.com/vitejs/vite/pull/23915) fix(create-vite): include template files in package | [0.1, 0.5]h | Qwen/Qwen3-Coder-480B-A35B-Instruct | 1, 1 | single-behavior |
| [#23915](https://github.com/vitejs/vite/pull/23915) fix(create-vite): include template files in package | [0.1, 0.5]h | deepseek-ai/DeepSeek-V3.2 | none | — |
| [#23915](https://github.com/vitejs/vite/pull/23915) fix(create-vite): include template files in package | [0.1, 0.5]h | meta-llama/Llama-3.3-70B-Instruct-Turbo | none | — |
| [#23915](https://github.com/vitejs/vite/pull/23915) fix(create-vite): include template files in package | [0.1, 0.5]h | moonshotai/Kimi-K2.5 | none | — |
| [#23915](https://github.com/vitejs/vite/pull/23915) fix(create-vite): include template files in package | [0.1, 0.5]h | deepseek/deepseek-v3.2 | none | — |
| [#23935](https://github.com/vitejs/vite/pull/23935) fix: await overlapping plugin container close calls | [0.75, 3]h | Qwen/Qwen3-Coder-480B-A35B-Instruct | 2 | component |
| [#23935](https://github.com/vitejs/vite/pull/23935) fix: await overlapping plugin container close calls | [0.75, 3]h | deepseek-ai/DeepSeek-V3.2 | none | — |
| [#23935](https://github.com/vitejs/vite/pull/23935) fix: await overlapping plugin container close calls | [0.75, 3]h | meta-llama/Llama-3.3-70B-Instruct-Turbo | none | — |
| [#23935](https://github.com/vitejs/vite/pull/23935) fix: await overlapping plugin container close calls | [0.75, 3]h | deepseek/deepseek-v3.2 | none | — |
| [#23914](https://github.com/vitejs/vite/pull/23914) fix(wasm): reject `.wasm` outside `server.fs` | [0.5, 2]h | Qwen/Qwen3-Coder-480B-A35B-Instruct | 2 | single-behavior |
| [#23914](https://github.com/vitejs/vite/pull/23914) fix(wasm): reject `.wasm` outside `server.fs` | [0.5, 2]h | deepseek-ai/DeepSeek-V3.2 | none | — |
| [#23914](https://github.com/vitejs/vite/pull/23914) fix(wasm): reject `.wasm` outside `server.fs` | [0.5, 2]h | meta-llama/Llama-3.3-70B-Instruct-Turbo | 2, 1 | component, single-behavior |
| [#23909](https://github.com/vitejs/vite/pull/23909) fix(build): resolve dynamic imports with queries appended when collecting CSS dependencies | [1, 4]h | Qwen/Qwen3-Coder-480B-A35B-Instruct | none | — |
| [#23909](https://github.com/vitejs/vite/pull/23909) fix(build): resolve dynamic imports with queries appended when collecting CSS dependencies | [1, 4]h | deepseek-ai/DeepSeek-V3.2 | none | — |
| [#23909](https://github.com/vitejs/vite/pull/23909) fix(build): resolve dynamic imports with queries appended when collecting CSS dependencies | [1, 4]h | meta-llama/Llama-3.3-70B-Instruct-Turbo | none | — |
| [#23877](https://github.com/vitejs/vite/pull/23877) test: move the dynamic-import cases of optimize-deps to dynamic-import | [1, 4]h | Qwen/Qwen3-Coder-480B-A35B-Instruct | 2 | component |
| [#23877](https://github.com/vitejs/vite/pull/23877) test: move the dynamic-import cases of optimize-deps to dynamic-import | [1, 4]h | deepseek-ai/DeepSeek-V3.2 | none | — |
| [#23877](https://github.com/vitejs/vite/pull/23877) test: move the dynamic-import cases of optimize-deps to dynamic-import | [1, 4]h | meta-llama/Llama-3.3-70B-Instruct-Turbo | none | — |
| [#23849](https://github.com/vitejs/vite/pull/23849) fix(bundled-dev): reload when hmr cannot run an entry again | [3, 8]h | Qwen/Qwen3-Coder-480B-A35B-Instruct | none | — |
| [#23849](https://github.com/vitejs/vite/pull/23849) fix(bundled-dev): reload when hmr cannot run an entry again | [3, 8]h | deepseek-ai/DeepSeek-V3.2 | none | — |
| [#23849](https://github.com/vitejs/vite/pull/23849) fix(bundled-dev): reload when hmr cannot run an entry again | [3, 8]h | meta-llama/Llama-3.3-70B-Instruct-Turbo | 4, 4 | component, multiple-components |

## Failures

- deepinfra/Qwen/Qwen3-Coder-480B-A35B-Instruct: {'invalid assessment schema': 4, 'invalid assessor JSON': 2, 'assessment turn budget exhausted': 7}
- deepinfra/deepseek-ai/DeepSeek-V3.2: {'invalid assessor JSON': 3, 'assessment turn budget exhausted': 15}
- deepinfra/meta-llama/Llama-3.3-70B-Instruct-Turbo: {'assessor did not inspect code or diffs for every PR': 11, 'invalid assessor JSON': 3}
- deepinfra/moonshotai/Kimi-K2.5: {'The operation was aborted due to timeout': 3}
- openrouter/deepseek/deepseek-v3.2: {'assessor HTTP 401': 6}

## Reproduce

Run `npx tsx scripts/assessor-pilot.ts --manifest MANIFEST.json --out OUTPUT_DIR`; `--prepare` freezes inputs without model calls. The manifest selects repositories, PR numbers, models, trial count, dated catalog rates and an estimated API budget. Keys remain in environment variables. Existing result rows are skipped on resume. The experiment uses its own SQLite database, keeping sample work separate from personal delivery metrics.

Generate this report with `python3 scripts/assessor-pilot-report.py OUTPUT_DIR`.
