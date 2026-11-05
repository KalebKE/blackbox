"""Summarize live assessor trials without treating agreement as ground truth."""
import collections
import itertools
import json
import math
import pathlib
import statistics
import sys

root = pathlib.Path(sys.argv[1])
rows = []
for p in [root / 'results.jsonl', root / 'deepseek-fallback/results.jsonl']:
    if p.exists():
        rows.extend(json.loads(line) for line in p.read_text().splitlines() if line)
inputs = json.loads((root / 'inputs.json').read_text())
reference = json.loads((root / 'review-reference.json').read_text())['prs']
models = sorted(set((r['provider'], r['model']) for r in rows))
summary = []
for provider, model in models:
    runs = [r for r in rows if (r['provider'], r['model']) == (provider, model)]
    valid = [r for r in runs if r['row']['status'] == 'complete']
    groups = [[r for r in valid if r['pr'] == p['number']] for p in inputs]
    cvs = [statistics.pstdev([r['assessment']['expert_hours']['central'] for r in g]) / statistics.mean(r['assessment']['expert_hours']['central'] for r in g) for g in groups if len(g) >= 2]
    pairs = list(itertools.chain.from_iterable(itertools.combinations(g, 2) for g in groups))
    all_three = [g for g in groups if len(g) == 3]
    summary.append(dict(provider=provider, model=model, runs=len(runs), complete=len(valid), fully_completed_tasks=len(all_three),
        median_within_task_cv=statistics.median(cvs) if cvs else None,
        scope_pair_agreement=sum(a['assessment']['scope'] == b['assessment']['scope'] for a,b in pairs) / len(pairs) if pairs else None,
        reasoning_pair_agreement=sum(a['assessment']['reasoning'] == b['assessment']['reasoning'] for a,b in pairs) / len(pairs) if pairs else None,
        valid_repeat_pairs=len(pairs),
        unanimous_scope_tasks=sum(len(set(r['assessment']['scope'] for r in g)) == 1 for g in all_three),
        hours_within_review_range=sum(reference[str(r['pr'])]['plausible_hours'][0] <= r['assessment']['expert_hours']['central'] <= reference[str(r['pr'])]['plausible_hours'][1] for r in valid),
        estimated_api_usd=sum(r['row']['cost_usd'] or 0 for r in runs), unknown_usage_runs=sum(r['row']['cost_usd'] is None and r['row']['error'] != 'assessor HTTP 401' for r in runs),
        median_seconds=statistics.median(r['elapsed_seconds'] for r in runs), errors=dict(collections.Counter(r['row']['error'] for r in runs if r['row']['error']))))
result = dict(models=summary, trials=rows)
(root / 'summary.json').write_text(json.dumps(result, indent=2))
percent = lambda n: '—' if n is None else f'{100*n:.0f}%'
lines = ['# Assessor sizing pilot', '', 'Six public Vite PRs, three independent trials per model, frozen base/head revisions, expert-hours-v1 rubric. Each trial has an 8-turn / 4,096-output-token / 180-second limit. Default provider sampling and routing apply; no fixed seed. Inputs, traces, immutable assessments, manifests and a pre-trial review reference are retained locally.', '', 'This measures repeatability and schema/tool compliance. The review reference is a provisional Codex code review, not measured human work or independent ground truth. Agreement does not establish accuracy. Trials are observational and public benchmark familiarity/contamination is possible.', '', '| Model | Valid | Tasks with 3 valid trials | Scope agreement¹ | Reasoning agreement¹ | Median hours CV² | Estimated API cost³ |', '|---|---:|---:|---:|---:|---:|---:|']
for s in summary:
    lines.append(f"| {s['model']} ({s['provider']}) | {s['complete']}/{s['runs']} | {s['fully_completed_tasks']}/6 | {percent(s['scope_pair_agreement'])} | {percent(s['reasoning_pair_agreement'])} | {percent(s['median_within_task_cv'])} | ${s['estimated_api_usd']:.3f} |")
lines += ['', '¹ Pairwise agreement among valid repeats on the same PR; missing/invalid trials are excluded here and included in the Valid column. ² Population standard deviation / mean within each PR with at least two valid trials, then median across PRs; lower is more repeatable. ³ Standard token-rate estimates at catalog prices, with all failed-call usage included when available; cache discounts excluded. Authentication failures are not charged. Timeouts may have unknown billed usage.', '', '| PR and task | Pre-trial review range | Model | Valid trial hours | Scope labels |', '|---|---|---|---|---|']
for p in inputs:
    for provider, model in models:
        rr = [r for r in rows if r['pr'] == p['number'] and r['model'] == model and r['provider'] == provider]
        if not rr: continue
        valid = [r for r in rr if r['row']['status'] == 'complete']
        hours = ', '.join(str(r['assessment']['expert_hours']['central']) for r in valid) or 'none'
        scopes = ', '.join(sorted(set(r['assessment']['scope'] for r in valid))) or '—'
        lines.append(f"| [#{p['number']}]({p['url']}) {p['title']} | {reference[str(p['number'])]['plausible_hours']}h | {model} | {hours} | {scopes} |")
lines += ['', '## Failures', '']
for s in summary:
    if s['errors']: lines.append(f"- {s['provider']}/{s['model']}: {s['errors']}")
lines += ['', '## Reproduce', '', 'Run `npx tsx scripts/assessor-pilot.ts --manifest MANIFEST.json --out OUTPUT_DIR`; `--prepare` freezes inputs without model calls. The manifest selects repositories, PR numbers, models, trial count, dated catalog rates and an estimated API budget. Keys remain in environment variables. Existing result rows are skipped on resume. The experiment uses its own SQLite database, keeping sample work separate from personal delivery metrics.', '', 'Generate this report with `python3 scripts/assessor-pilot-report.py OUTPUT_DIR`.', '']
(root / 'report.md').write_text('\n'.join(lines))
print(json.dumps(summary, indent=2))
