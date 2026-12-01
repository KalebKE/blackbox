import { describe, expect, it } from 'vitest';
import { analyze, efficiencyQuery, type Fact, type Snapshot } from '@/lib/deliveries/efficiency';
import { rankCandidates } from '@/lib/deliveries/task-comparison';

const costs = (n: number) => {
  const c = { known_usd: n, total_usd: n as number | null, missing_records: 0, records: 1 };
  return { api_equivalent_usd: { ...c }, charged_usd: { ...c }, marginal_usd: { ...c } };
};
function fact(id: string, model: string, cost: number, patch: Partial<Fact> = {}): Fact {
  return { id, repo: 'acme/app', title: id, urls: [], date: '2026-11-01T12:00:00Z', tier: 'unverified', closed: true, merged: true, eligible: true,
    points: 3, hours: 4, low: 2, high: 6, type: 'feature', scope: 'component', workflow: model, workflowIncomplete: true,
    models: [{ key: model, label: model, costs: costs(cost) }], costs: costs(cost), ...patch };
}
function snapshot(facts: Fact[]): Snapshot { return { generated_at: '2026-11-04', configuration: 'assessor', configurations: ['assessor'], facts, unallocated: costs(0) }; }
const q = efficiencyQuery.parse({ window: 'all', timezone: 'UTC', cohort: 'comparable' });
const cohort = (model: string, n: number, successes: number, cost: number) => Array.from({ length: n }, (_, i) => fact(`${model}-${i}`, model, cost, { merged: i < successes }));
const rank = (s: Snapshot, query = q) => rankCandidates(analyze(s, query).task_comparison.models, '1–<2', query);

describe('cost per successful task recommendations', () => {
  it('ranks all qualifying candidates by cost per success, charging failures and retries', () => {
    const s = snapshot([...cohort('cheap-attempt', 40, 16, 2), ...cohort('reliable', 40, 40, 4), ...cohort('premium', 40, 40, 8)]);
    const rows = rank(s, { ...q, success_target: 0 });
    expect(rows.map(r => [r.key, r.cell.cost_per_success])).toEqual([['reliable', 4], ['cheap-attempt', 5], ['premium', 8]]);
    expect(rows[1].cell).toMatchObject({ known_cost: 80, successes: 16, failures: 24 });
    const defaults = rank(s);
    expect(defaults.map(r => [r.key, r.qualified])).toEqual([['reliable', true], ['premium', true], ['cheap-attempt', false]]);
  });
  it('does not recommend a lucky 1/1; controls change rankings without changing cards or timeline', () => {
    const s = snapshot([...cohort('reliable', 40, 40, 4), ...cohort('lucky', 1, 1, .01)]);
    const before = analyze(s, q), after = analyze(s, { ...q, success_target: 100, min_outcomes: 1, compare_bucket: '<0.5', view: 'workflows' });
    expect(rank(s)[0].key).toBe('reliable');
    expect(rank(s)[1].reasons).toContain('small_sample');
    expect(rank(s, { ...q, min_outcomes: 1 })[1].reasons).toEqual(['below_target']);
    expect(rank(s, { ...q, min_outcomes: 1, success_target: 0 })[0].key).toBe('lucky');
    expect(rank(s, { ...q, success_target: 100 }).every(r => !r.qualified)).toBe(true);
    expect(after.totals).toEqual(before.totals); expect(after.trend).toEqual(before.trend);
  });
  it('withholds standalone helper credit on mixed PRs and counts full workflow cost once', () => {
    const f = fact('mixed', 'cheap-helper', 10, { models: [{ key: 'cheap-helper', label: 'helper', costs: costs(1) }, { key: 'strong', label: 'strong', costs: costs(9) }] });
    const d = analyze(snapshot([f]), q).task_comparison;
    expect(d.models).toEqual([]); expect(d.combinations[0].cells[0]).toMatchObject({ n: 1, known_cost: 10, cost_per_success: 10 });
    expect(d.coverage.mixed_model).toBe(1);
  });
  it('deduplicates model identities across arms and includes the entire PR cost', () => {
    const f = fact('one', 'same', 12); f.models.push({ key: 'same', label: 'same', costs: costs(2) });
    const d = analyze(snapshot([f]), q).task_comparison;
    expect(d.models).toHaveLength(1); expect(d.models[0].cells[0]).toMatchObject({ n: 1, known_cost: 12 });
    f.unknownModel = true;
    expect(analyze(snapshot([f]), q).task_comparison.models).toHaveLength(0);
  });
  it('does not let comparable-cohort filtering erase missing-cost failures', () => {
    const missing = fact('missing', 'a', 3, { merged: false }); missing.costs.api_equivalent_usd.total_usd = null; missing.costs.api_equivalent_usd.missing_records = 1;
    const s = snapshot([...cohort('a', 10, 10, 4), missing]), d = analyze(s, q);
    expect(d.totals.n).toBe(10);
    const row = rank(s)[0]; expect(row.cell).toMatchObject({ n: 11, failures: 1, known_cost: 43, cost_per_success: null, missing_cost: 1 });
    expect(row.reasons).toContain('missing_price'); expect(row.qualified).toBe(false);
    expect(rank(s, { ...q, basis: 'charged_usd' })[0].cell.cost_per_success).toBe(4.3);
  });
  it('keeps pending and unknown clean outcomes in candidates and blocks recommendations', () => {
    const facts = cohort('a', 10, 10, 4).map(f => ({ ...f, tier: 'verified-clean' as const }));
    const rows = rank(snapshot([...facts, fact('unknown', 'a', 1), fact('pending', 'a', 2, { tier: 'pending' })]), { ...q, success: 'clean' });
    expect(rows[0].cell).toMatchObject({ n: 12, outcomes: 10, successes: 10, unknown: 2, known_cost: 43, cost_per_success: null });
    expect(rows[0].reasons).toContain('unknown_outcome');
  });
  it('retains zero-success and unsized evidence without inventing ratios or buckets', () => {
    const s = snapshot([...cohort('failed', 10, 0, 1), fact('unsized', 'failed', 20, { points: null, merged: false })]);
    const d = analyze(s, q).task_comparison;
    expect(d.coverage.unsized).toBe(1); expect(rank(s)[0].cell).toMatchObject({ n: 10, cost_per_success: null, success_rate: 0 });
    expect(rank(s)[0].reasons).toContain('no_successes');
    expect(d.models[0].cells.map(c => c.bucket)).toEqual(['1–<2']);
  });
  it('separates workflow ids, versions, hashes and incomplete historical signatures', () => {
    const reference = { id: 'pipeline', version: '1', configuration_hash: 'hash1' };
    const f = fact('base', 'a', 2, { workflow: 'Same display name', workflowIdentity: reference, workflowIncomplete: false });
    const rows = [f, { ...f, id: 'version', workflowIdentity: { ...reference, version: '2' } }, { ...f, id: 'config', workflowIdentity: { ...reference, configuration_hash: 'hash2' } }, { ...f, id: 'other', workflowIdentity: { ...reference, id: 'other' } }, { ...f, id: 'legacy', workflowIdentity: undefined, workflowIncomplete: true }];
    const d = analyze(snapshot(rows), q).task_comparison;
    expect(d.workflows).toHaveLength(4); expect(d.workflows.filter(w => w.observed)).toHaveLength(0);
    expect(d.workflows.every(w => w.cells[0].known_cost === 2)).toBe(true);
  });
  it('ranks within a size bucket by cost per successful work unit, not per PR', () => {
    // Both land in 1–<2: a 3-point/4-hour PR is 1.00 unit, a 5-point/8-hour PR is 1.83.
    const small = Array.from({ length: 40 }, (_, i) => fact(`small-${i}`, 'small-prs', 4));
    const large = Array.from({ length: 40 }, (_, i) => fact(`large-${i}`, 'large-prs', 6, { points: 5, hours: 8, low: 6, high: 10 }));
    const rows = rank(snapshot([...small, ...large]));
    expect(rows.map(r => r.key)).toEqual(['large-prs', 'small-prs']);
    expect(rows[0].cell.cost_per_work_unit).toBeCloseTo(6 / (0.5 * 5 / 3 + 0.5 * 8 / 4), 6);
    expect(rows[1].cell.cost_per_work_unit).toBeCloseTo(4, 6);
    expect(rows[0].cell.cost_per_success).toBe(6);
  });
  it('qualifies on the lower bound of the success interval, not the observed rate', () => {
    const rows = rank(snapshot([...cohort('nine-of-ten', 10, 9, 4), ...cohort('forty-of-forty', 40, 40, 5)]));
    expect(rows.map(r => [r.key, r.qualified])).toEqual([['forty-of-forty', true], ['nine-of-ten', false]]);
    expect(rows[1].reasons).toEqual(['below_target']);
    expect(rows[1].cell.success_rate).toBe(0.9);
    expect(rows[1].cell.interval![0]).toBeLessThan(0.9);
  });
  it('counts a merged PR that was later reverted as a failure under the merged criterion', () => {
    const delivered = cohort('a', 10, 10, 4);
    const reverted = fact('reverted', 'a', 4, { tier: 'failed' });
    const d = analyze(snapshot([...delivered, reverted]), q);
    expect(d.totals).toMatchObject({ successes: 10, outcomes: 11, work_units: 10, known_cost: 44 });
    expect(d.totals.efficiency).toBeCloseTo(4.4, 6);
    expect(d.task_comparison.models[0].cells[0]).toMatchObject({ successes: 10, failures: 1 });
  });
  it('applies repository, scope, type, size, dates and closure gates before ranking', () => {
    const s = snapshot([fact('good', 'a', 2), fact('open', 'a', 2, { closed: false }), fact('branch', 'a', 2, { eligible: false }), fact('old', 'a', 2, { date: '2026-08-01T00:00:00Z' }), fact('repo', 'a', 2, { repo: 'other/app' }), fact('scope', 'a', 2, { scope: 'multiple-systems' }), fact('type', 'a', 2, { type: 'bugfix' })]);
    const d = analyze(s, { ...q, repo: 'acme/app', scope: 'component', task_type: 'feature', from: '2026-11-01', to: '2026-11-01', bucket: '1–<2', model: 'a' }).task_comparison;
    expect(d.models[0].cells[0].n).toBe(1);
    expect(analyze(s, { ...q, bucket: '16+' }).task_comparison.models).toHaveLength(0);
  });
});

describe('comparison selectors', () => {
  const model = (provider: string | null, name: string, effort: string, billing: 'metered' | 'subscription' | 'unknown' = 'unknown') => ({
    key: JSON.stringify([provider, name, effort]), label: name, costs: costs(1), billing_modes: [billing],
  });
  it('filters billing before aggregation, retaining failed attempts and exact cost percentiles', () => {
    const api = model('openrouter', 'qwen/coder', 'high', 'metered');
    const subscription = { ...api, billing_modes: ['subscription' as const] };
    const rows = [fact('api-success', api.key, 4, { models: [api] }), fact('api-failure', api.key, 6, { merged: false, models: [api] }),
      fact('subscription', api.key, 90, { models: [subscription] }), fact('unknown', api.key, 30, { models: [{ ...api, billing_modes: undefined }] })];
    const s = snapshot(rows);
    const d = analyze(s, { ...q, compare_billing: 'metered' });
    expect(d.task_comparison.models[0].cells[0]).toMatchObject({ n: 2, successes: 1, failures: 1, known_cost: 10, cost_per_success: 10,
      cost_distribution: { median: 5, p90: 5.8, unsuccessful_costs: [6] } });
    expect(analyze(s, { ...q, compare_billing: 'subscription' }).task_comparison.models[0].cells[0].n).toBe(1);
    expect(analyze(s, { ...q, compare_billing: 'unknown' }).task_comparison.models[0].cells[0].n).toBe(1);
    expect(d.totals).toEqual(analyze(s, q).totals);
    expect(d.trend).toEqual(analyze(s, q).trend);
  });
  it('requires provider, model and effort to match the same participant; workflows keep their full cost', () => {
    const openai = model(null, 'gpt-5', 'high', 'metered'), claude = model(null, 'claude-opus', 'low', 'subscription');
    const s = snapshot([fact('mixed', 'unused', 100, { models: [openai, claude] }), fact('single', 'unused', 10, { models: [openai] })]);
    const d = analyze(s, { ...q, compare_provider: 'openai', compare_model: 'gpt-5', compare_effort: 'high' }).task_comparison;
    expect(d.models[0].cells[0]).toMatchObject({ n: 1, known_cost: 10 });
    expect(d.combinations.flatMap(w => w.cells).reduce((sum, c) => sum + c.known_cost, 0)).toBe(100);
    expect(d.workflows).toHaveLength(0);
    expect(analyze(s, { ...q, compare_provider: 'openai', compare_effort: 'low' }).task_comparison.combinations).toHaveLength(0);
    expect(analyze(s, { ...q, compare_billing: 'mixed' }).task_comparison.combinations[0].cells[0].known_cost).toBe(100);
  });
  it('keeps explicit serving providers and full filter options after narrowing a selection', async () => {
    const { filterTaskComparison, comparisonOptions } = await import('@/lib/deliveries/task-comparison');
    const routed = model('openrouter', 'claude-opus', 'high', 'metered'), native = model(null, 'claude-opus', 'low');
    const s = snapshot([fact('routed', 'unused', 5, { models: [routed] }), fact('native', 'unused', 2, { models: [native] })]);
    const d = analyze(s, { ...q, compare_provider: 'openrouter' }).task_comparison;
    expect(d.models).toHaveLength(1);
    expect(comparisonOptions(d, {}).providers).toEqual(['anthropic', 'openrouter']);
    const reset = filterTaskComparison(d, {});
    expect(reset.models).toHaveLength(2);
    expect(comparisonOptions(d, { compare_provider: 'anthropic' }).efforts).toEqual(['low']);
    expect(d.samples?.[0].models[0]).not.toHaveProperty('costs');
  });
  it('does not infer subscription billing from a missing or zero reported price', () => {
    const f = fact('unrecorded', 'test', 0); f.costs.charged_usd.total_usd = null;
    const s = snapshot([f]);
    expect(analyze(s, { ...q, compare_billing: 'subscription' }).task_comparison.models).toHaveLength(0);
    expect(analyze(s, { ...q, compare_billing: 'unknown' }).task_comparison.models).toHaveLength(1);
  });
});

 it('groups model combinations across tools, order and retries, preserving exact effort and provider identities', () => {
   const m = (provider: string | null, model: string, effort: string) => ({ key: JSON.stringify([provider, model, effort]), label: model, costs: costs(1) });
   const models = [m('openai', 'gpt-example', 'high'), m('anthropic', 'claude-example', 'low')];
   const a = fact('a', 'unused', 5, { models, workflow: 'aider', workflowSignature: 'aider-v1' });
   const b = fact('b', 'unused', 7, { models: [models[1], models[0], models[1]], merged: false, workflow: 'custom', workflowSignature: 'custom-v9' });
   const d = analyze(snapshot([a,b]), q).task_comparison;
   expect(d.combinations).toHaveLength(1); expect(d.workflows).toHaveLength(0);
   expect(d.combinations[0].cells[0]).toMatchObject({ n: 2, successes: 1, failures: 1, known_cost: 12, cost_per_success: 12 });
   const differentEffort = { ...a, id: 'effort', models: [models[0], m('anthropic', 'claude-example', 'high')] };
   const differentProvider = { ...a, id: 'provider', models: [models[0], m('openrouter', 'claude-example', 'low')] };
   expect(analyze(snapshot([a,differentEffort,differentProvider]), q).task_comparison.combinations).toHaveLength(3);
   expect(analyze(snapshot([{ ...a, unknownModel: true }]), q).task_comparison.combinations).toHaveLength(0);
   const filtered = analyze(snapshot([a,b,differentEffort]), { ...q, combination: d.combinations[0].key });
   expect(filtered.totals.n).toBe(2);
   expect(analyze(snapshot([fact('duplicates', 'unused', 1, { models: [m(null, 'gpt-example', 'high'), m('openai', 'gpt-example', 'high')] })]), q).task_comparison.combinations).toHaveLength(0);
 });
