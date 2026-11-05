"""Paired rubric comparison; failed/missing outputs remain visible in every denominator."""
import collections,itertools,json,pathlib,statistics,sys
root=pathlib.Path(sys.argv[1])
rungs=[.5,1,2,3,5,8,13,21,34]
def read(folder):
 f=root/folder/'results.jsonl'
 return [json.loads(s) for s in f.read_text().splitlines() if s] if f.exists() else []
def distance(a,b):return abs(rungs.index(a)-rungs.index(b))
def affine_rung_prediction(xs, ys, x):
 # Fit only on other tasks; constrain to a monotone mapping and the finite ladder.
 mx=sum(xs)/len(xs);my=sum(ys)/len(ys)
 variance=sum((v-mx)**2 for v in xs)
 slope=max(0,sum((a-mx)*(b-my) for a,b in zip(xs,ys))/variance) if variance else 0
 return max(0,min(len(rungs)-1,round(my+slope*(x-mx))))
assert affine_rung_prediction([1,2,3],[2,4,6],4)==8
assert affine_rung_prediction([2,2],[3,3],6)==3

def summarize(rows,labels=None):
 out=[]
 for model,variant in sorted(set((r['model'],r['variant']) for r in rows)):
  rr=[r for r in rows if r['model']==model and r['variant']==variant];ok=[r for r in rr if r['assessment']]
  groups=collections.defaultdict(list)
  for r in ok:groups[r['pr']].append(r)
  pairs=list(itertools.chain.from_iterable(itertools.combinations(g,2) for g in groups.values()))
  out.append(dict(model=model,variant=variant,runs=len(rr),valid=len(ok),point_repeat_agreement=sum(a['assessment']['complexity_points']==b['assessment']['complexity_points'] for a,b in pairs)/len(pairs) if pairs else None,scope_repeat_agreement=sum(a['assessment']['scope']==b['assessment']['scope'] for a,b in pairs)/len(pairs) if pairs else None,repeat_pairs=len(pairs),within_one_rung=sum(distance(r['assessment']['complexity_points'],labels[str(r['pr'])])<=1 for r in ok)/len(ok) if ok and labels else None,exact_label=sum(r['assessment']['complexity_points']==labels[str(r['pr'])] for r in ok)/len(ok) if ok and labels else None,mean_rung_error=statistics.mean(distance(r['assessment']['complexity_points'],labels[str(r['pr'])]) for r in ok) if ok and labels else None,blocking_gaps=sum(bool(r['assessment']['missing_information']) for r in ok),estimated_usd=sum(r['known_api_estimate_usd'] or 0 for r in rr),unknown_usage=sum(r['known_api_estimate_usd'] is None and r['http_status'] not in [400,401,403,404] for r in rr),median_seconds=statistics.median(r['elapsed_seconds'] for r in rr),errors=dict(collections.Counter(r['error'] for r in rr if r['error']))))
 return out
rows=read('screened-results');held=read('heldout-transfer-results')+read('heldout-guide-results')+read('heldout-verbatim-results');labels={str(r['number']):r['historical_points'] for r in json.loads((root/'heldout-issues-original.json').read_text()) if 'historical_points' in r};stats=summarize(rows);hs=summarize(held,labels)
summary=dict(prs=stats,heldout=hs,preflight=summarize(read('results')+read('heldout-results')+read('heldout-controlled-results')),cost_known=sum(r['known_api_estimate_usd'] or 0 for r in rows+held+read('results')+read('heldout-results')+read('heldout-controlled-results')),unknown_usage=sum(r['known_api_estimate_usd'] is None and r['http_status'] not in [400,401,403,404] for r in rows+held+read('results')+read('heldout-results')+read('heldout-controlled-results')))
# Leave ONE WHOLE ISSUE out, including all its repeated trials. No test-label leakage.
cv=[]
for model,variant in sorted(set((r['model'],r['variant']) for r in held)):
 rr=[r for r in held if r['model']==model and r['variant']==variant and r['assessment']]
 groups=collections.defaultdict(list)
 for r in rr: groups[str(r['pr'])].append(rungs.index(r['assessment']['complexity_points']))
 medians={task:int(statistics.median(values)) for task,values in groups.items()}
 folds=[]
 for task,prediction in medians.items():
  train=[other for other in medians if other!=task]
  if len(train)<4:continue
  offset=int(statistics.median(rungs.index(labels[t])-medians[t] for t in train))
  adjusted=max(0,min(len(rungs)-1,prediction+offset));expected=rungs.index(labels[task])
  affine=affine_rung_prediction([medians[t] for t in train],[rungs.index(labels[t]) for t in train],prediction)
  folds.append(dict(task=task,training_tasks=train,offset=offset,raw_error=abs(prediction-expected),adjusted_error=abs(adjusted-expected),affine_error=abs(affine-expected)))
 cv.append(dict(model=model,variant=variant,tasks=len(folds),raw_exact=sum(f['raw_error']==0 for f in folds),adjusted_exact=sum(f['adjusted_error']==0 for f in folds),raw_mean_error=statistics.mean(f['raw_error'] for f in folds) if folds else None,adjusted_mean_error=statistics.mean(f['adjusted_error'] for f in folds) if folds else None,affine_exact=sum(f['affine_error']==0 for f in folds),affine_mean_error=statistics.mean(f['affine_error'] for f in folds) if folds else None,folds=folds))
summary['leave_one_issue_out']=cv
summary['pr_usable_matrix_complete']=all(sum(r['model']==m and r['variant']==v for r in rows)==18 for m in ['Qwen/Qwen3-Coder-480B-A35B-Instruct','deepseek-ai/DeepSeek-V3.2','Qwen/Qwen3.8-Flash','XiaomiMiMo/MiMo-V2.6-Pro'] for v in ['unanchored','house-guide','decomposed'])
summary['historical_matrix_complete']=len(held)==192
probes=read('probe-results')
summary['cost_known']+=sum(r['known_api_estimate_usd'] or 0 for r in probes)
summary['unknown_usage']+=sum(r['known_api_estimate_usd'] is None for r in probes)

(root/'summary.json').write_text(json.dumps(summary,indent=2))
pct=lambda x:'—' if x is None else f'{x:.0%}'
lines=['# Model and pointing-heuristic calibration sweep','', 'Frozen Vite PRs are assessed under three paired conditions: unanchored relative points; the shared project Fibonacci guide; and that guide plus semantic work decomposition. Scope definitions, output schema, evidence and serving settings are identical within the controlled sweep. Points and expert-hours are independent outputs.','', 'Five models were screened. GLM-5.3 Flash was stopped after repeated token-budget/time failures; its recorded attempts remain in the PR table and unrun trials are excluded from repeat agreement. The four usable models are assessed on the full PR matrix; per-row denominators show recorded coverage.\n\nServing settings: DeepInfra, reasoning_effort=none, temperature=0.2, strict JSON schema, 4,096 output-token limit, 90-second deadline, three trials per case. Provider-default preflight calls are retained separately. Full protocols, manifests, source guide hashes, input hashes, responses and results are in the local experiment folder.','', '## PR repeatability','', '| Model | Rubric | Valid | Point agreement | Scope agreement | Blocking gaps | API estimate |','|---|---|---:|---:|---:|---:|---:|']
for s in stats:lines.append(f"| {s['model']} | {s['variant']} | {s['valid']}/{s['runs']} | {pct(s['point_repeat_agreement'])} | {pct(s['scope_repeat_agreement'])} | {s['blocking_gaps']} | ${s['estimated_usd']:.3f} |")
lines+=['','Agreement uses same-task pairs of valid outputs. Invalid trials stay visible in Valid; small or incomplete groups cannot establish reliability.','', '## PR point estimates','', '| PR | Model | Unanchored trials | House-guide trials | Decomposed trials |','|---|---|---|---|---|']
for pr in sorted(set(r['pr'] for r in rows)):
 for model in sorted(set(r['model'] for r in rows)):
  cells=[]
  for v in ['unanchored','house-guide','decomposed']:
   rr=sorted([r for r in rows if r['pr']==pr and r['model']==model and r['variant']==v],key=lambda r:r['trial']);cells.append(', '.join(str(r['assessment']['complexity_points']) if r['assessment'] else 'failed' for r in rr))
  lines.append(f"| [#{pr}](https://github.com/vitejs/vite/pull/{pr}) | {model} | "+' | '.join(cells)+' |')
lines+=['','## Expert-hours remain a separate estimate','','Central-hour median and min–max across three decomposition trials. These estimates have no timed human baseline and must not be interpreted as measured time saved.','','| PR | Model | Median central hours | Trial min–max |','|---|---|---:|---|']
for pr in sorted(set(r['pr'] for r in rows)):
 for model in sorted(set(r['model'] for r in rows)):
  values=[r['assessment']['expert_hours']['central'] for r in rows if r['pr']==pr and r['model']==model and r['variant']=='decomposed' and r['assessment']]
  if values:lines.append(f"| #{pr} | {model} | {statistics.median(values)} | {min(values)}–{max(values)} |")
lines+=['','## Paired point changes','','For each model and task with valid medians in both conditions, compare median rung indices (not point-to-hour ratios). A lower rung is not automatically more accurate.','']
for model in sorted(set(r['model'] for r in rows)):
 changes=[]
 for pr in sorted(set(r['pr'] for r in rows)):
  values={v:[rungs.index(r['assessment']['complexity_points']) for r in rows if r['model']==model and r['pr']==pr and r['variant']==v and r['assessment']] for v in ['unanchored','house-guide','decomposed']}
  if values['house-guide'] and values['decomposed']:
   delta=statistics.median(values['decomposed'])-statistics.median(values['house-guide']);changes.append(delta)
 if changes:lines.append(f"- {model}: decomposition vs guide, {len(changes)} tasks, {sum(d<0 for d in changes)} lower, {sum(d==0 for d in changes)} unchanged, {sum(d>0 for d in changes)} higher median rungs.")
lines+=['','## Historical project-label transfer','', 'The house-guide condition uses a condensed cross-project guide; project-guide uses the exact frozen OBD2 guide, including its domain examples. Eight OBD2 issue specifications were taken from the repository’s recorded bulk-estimate table. Estimate/time annotations were removed from input bodies; labels were not supplied to models. Predictions are ex-ante specification sizing, not retrospective PR sizing. Historical labels are planning conventions with unknown authorship/validation, not ground truth. Several task types also resemble guide examples, so this tests rubric alignment and is not a clean unseen-task capability benchmark.','', '| Model | Rubric | Valid | Exact historical rung | Within one rung | Mean rung error | Point repeat agreement |','|---|---|---:|---:|---:|---:|---:|']
for s in hs:lines.append(f"| {s['model']} | {s['variant']} | {s['valid']}/{s['runs']} | {pct(s['exact_label'])} | {pct(s['within_one_rung'])} | {s['mean_rung_error'] if s['mean_rung_error'] is not None else '—'} | {pct(s['point_repeat_agreement'])} |")
lines+=['','| Issue | Historical points | Model / rubric | Trial points |','|---|---:|---|---|']
for pr in sorted(set(r['pr'] for r in held)):
 for model,v in sorted(set((r['model'],r['variant']) for r in held)):
  rr=sorted([r for r in held if r['pr']==pr and r['model']==model and r['variant']==v],key=lambda r:r['trial'])
  lines.append(f"| #{pr} | {labels[str(pr)]} | {model} / {v} | "+', '.join(str(r['assessment']['complexity_points']) if r['assessment'] else 'failed' for r in rr)+' |')
lines+=['','## Simple calibration check','','A median rung-offset correction is fit on the OTHER issue labels and tested on the held-out issue. All repeats for one issue remain in the same fold. Task predictions use the integer median rung; the offset uses the integer median label-minus-prediction rung difference. Values are clipped to the ladder. An additional monotone affine fit uses ordinary least squares on training-task rung indices, clips a negative slope to zero, then rounds/clips to the ladder. It tests scale compression separately from a constant offset. Both use held-out whole issues. These are small exploratory checks, not selected production corrections.','','| Model | Rubric | Issues | Raw exact | Corrected exact | Raw mean rung error | Corrected mean rung error | Affine exact | Affine mean rung error |','|---|---|---:|---:|---:|---:|---:|---:|---:|']
for s in cv:lines.append(f"| {s['model']} | {s['variant']} | {s['tasks']} | {s['raw_exact']} | {s['adjusted_exact']} | {s['raw_mean_error']} | {s['adjusted_mean_error']} | {s['affine_exact']} | {s['affine_mean_error']} |")
lines+=['','## Generated-artifact invariance probe','','Two counterfactual PR packets add 25 mechanically generated JSON fixture files (1,000 lines), explicitly keeping desired behavior and generator logic unchanged. These are synthetic controls, not actual GitHub revisions. Two models, two guide variants, three trials test sensitivity to irrelevant diff volume. These simple, disclosed perturbations do not establish adversarial robustness.','','| Source PR | Model / rubric | Original point trials | With generated padding |','|---|---|---|---|']
for source in [23915,23877]:
 for model,v in sorted(set((r['model'],r['variant']) for r in probes)):
  original=sorted([r for r in rows if r['pr']==source and r['model']==model and r['variant']==v],key=lambda r:r['trial'])
  perturbed=sorted([r for r in probes if r['pr']==source+100000 and r['model']==model and r['variant']==v],key=lambda r:r['trial'])
  points=lambda rr:', '.join(str(r['assessment']['complexity_points']) if r['assessment'] else 'failed' for r in rr)
  lines.append(f"| #{source} | {model} / {v} | {points(original)} | {points(perturbed)} |")
size_path=root/'size-baselines.json'
if size_path.exists():
 lines+=['','Legacy Blackbox size-only scores (expected to grow with file/line counts; this is a different metric from difficulty):','']
 for b in json.loads(size_path.read_text()):lines.append(f"- Case {b['number']}: {b['files']} files, {b['lines']} changed lines, size score {b['size_points']}.")
lines+=['','## Heuristic inventory','','- OBD2 and TracQi Web use a 0.5–34 complexity ladder; BillFold has the same rungs but recommends splitting some work at 21. All current guides explicitly point deliverable bugs.','- OBD2 bulk-estimate.py contains an older contradictory comment excluding bugs. Its recorded issue estimates are historical labels, not an executable assessment oracle. No estimation scripts were executed or project fields changed.','- Skeleton Crew resolves declared body/project estimates and maps them to routing tiers, rounding up. That consumes existing estimates rather than independently validating complexity.','- Blackbox’s legacy points.ts buckets files/LOC and explicitly measures diff size. Its score should remain separate from complexity and value. A mechanical fixture relocation can receive a large size bucket without being difficult engineering.','','## Limits and costs','',f"Known-usage standard-rate estimate: ${summary['cost_known']:.3f}; {summary['unknown_usage']} trials have unknown usage/charges. Cache discounts are excluded. Costs include recorded failed calls; estimates are not invoices.", '', 'PR review references are provisional and are not shown to models. Historical issue-label agreement is reported separately. Repeatability is measured at low temperature, on a small sample in two repositories; it is not pass^k, actual engineering value, human time saved, or proof of generalization. No production assessor configuration or historical metrics changed.','','Protocol documentation: [DeepInfra structured output](https://docs.deepinfra.com/chat/structured-outputs), [reasoning controls](https://docs.deepinfra.com/chat/reasoning).','','## Reproduce','','Run `npx tsx scripts/calibration-sweep.ts MANIFEST OUTPUT_DIR` with DEEPINFRA_API_KEY in the environment. Frozen protocol mismatch is rejected; recorded trials are skipped on resume. Graceful SIGINT/SIGTERM completes in-flight requests and stops scheduling more. The manifest controls models, variants, trial count, input path, API budget and serving parameters. Generate this report with `python3 scripts/calibration-report.py EXPERIMENT_ROOT`.','']
(root/'report.md').write_text('\n'.join(lines));print(json.dumps(summary,indent=2))
