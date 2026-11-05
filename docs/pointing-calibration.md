# Pointing calibration experiments

Blackbox keeps three different measures explicit:

- **Realized diff size:** the existing deterministic file/line buckets in `src/lib/points.ts`.
- **Relative task complexity:** the project's Fibonacci conventions, including design, coordination, uncertainty and verification.
- **Expert-hours:** a separate retrospective estimate for a familiar engineer without a coding agent. Points are never converted to hours with a fixed multiplier.

## Project rules inspected

The November 3 sweep read `.claude/docs/ESTIMATION_GUIDE.md` from OBD2, TracQi Web and BillFold; OBD2's `.github/scripts/bulk-estimate.py`; and Skeleton Crew's `Crew.Pointing` implementation. Exact source texts and SHA-256 hashes are retained with the experiment.

The current guides share rungs 0.5, 1, 2, 3, 5, 8, 13, 21 and 34. They use relative complexity rather than a clock, point deliverable bugs, and raise estimates for material uncertainty. Their examples vary by domain. BillFold recommends splitting certain 21-point tasks; OBD2/Web reserve the unconditional split rule for 34. The older bulk-estimate script comment excludes bugs, contradicting the current guides and some of its own recorded bug estimates.

Skeleton Crew consumes declared issue-body/project estimates and maps them to model tiers. Its resolution and rounding rules are useful provenance, but do not independently establish the task's complexity. Blackbox's legacy diff-size score is also a different quantity and remains useful only with its original meaning.

## Controlled comparisons

`scripts/lib/calibration.ts` defines a common schema and three shared-guide prompt conditions:

1. Unanchored: request relative points with no rung examples.
2. House guide: add the shared Fibonacci descriptions.
3. Decomposed: add an explicit inventory of semantic work, verification, mechanical movement and generated output. Avoid counting a fixture/test file as an independent production component; account for verification work without awarding points for raw volume.

A fourth transfer condition supplies the exact, frozen OBD2 guide, preserving domain-specific examples that a condensed cross-project guide can lose.

All conditions share scope definitions, blocking-context rules, output schema and model serving settings. Ordinary uncertainty is recorded separately from missing evidence that prevents defensible sizing. Individual missing-context decisions remain reviewable.

The runner uses an isolated artifact folder, freezes its protocol, resumes recorded trials, caps estimated API spend, records failed calls and accepts graceful shutdown. It does not change production assessor selection, delivery attribution, project estimates or historical metrics.

## Accuracy checks

The sweep includes six frozen public PRs, three repeats per condition/model, and generated-artifact counterfactuals. A separate transfer set uses eight OBD2 issue specifications with estimate/time annotations removed. Historical labels come from the recorded bulk-estimate table and remain hidden from the models. These are planning conventions with unknown authorship and validation, not gold-standard human measurements; guide examples overlap some task types.

Rung-offset calibration leaves one **whole issue** out, including all repeats, before testing a correction. Do not fit and evaluate on individual trials from the same issue: that leaks the task's label. Treat these small-sample checks as exploratory.

Use repository/rubric versions and declared-estimate provenance in any eventual production comparison. Preserve disagreement for review. A repeatable score can still be systematically biased, and a lower score is not automatically better.

Run:

```sh
npx tsx scripts/calibration-sweep.ts MANIFEST.json OUTPUT_DIR
python3 scripts/calibration-report.py EXPERIMENT_ROOT
```

Credentials remain in `DEEPINFRA_API_KEY` or `DEEPINFRA_TOKEN`. Manifests specify models, dated rates, inputs, conditions, repeats, estimated budget and serving controls. Frozen inputs and per-call raw outputs stay in `~/.blackbox/experiments/` rather than the personal delivery ledger.
