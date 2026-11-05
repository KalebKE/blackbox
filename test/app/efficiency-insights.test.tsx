import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { EfficiencyTimeline, type TimelinePoint } from '@/components/efficiency-timeline';
import { CostSpread } from '@/components/cost-spread';

const spend={merged:{prs:1,known_usd:10,missing_records:0},unmerged:{prs:1,known_usd:5,missing_records:0},total_usd:15,unmerged_share:1/3};
const series: TimelinePoint[]=[{week:'2026-11-02',efficiency:15,spend:15,n:2,unscored:0,totalCount:2,coverage:'2 PRs compared',href:'/?repo=acme%2Fapp&period=2026-11-02',outcomes:spend,work:[{bucket:'1–<2',work_units:1,deliveries:1}]}];
const render=(view:'efficiency'|'spend'|'work')=>renderToStaticMarkup(<EfficiencyTimeline series={series} spend={spend} buckets={['1–<2']} initialView={view} success="merged"/>);
describe('delivery insight charts',()=>{
 it('offers all three timeline modes and an outcome-spend chart without adding headline cards',()=>{
  const html=render('efficiency');
  expect(html).toContain('Cost per work unit over time');expect(html).toContain('Work delivered');expect(html).toContain('Spend by merge outcome');expect(html).toContain('33.3% of spend');
  expect(html).toContain('name="timeline" value="efficiency"');expect(html).toContain('repo=acme%2Fapp');
 });
 it('plots spend in dollars and delivered work as a labeled stack of work-unit buckets',()=>{
  expect(render('spend')).toContain('PR spend over time');
  const html=render('work');expect(html).toContain('Delivered work units by task size over time');expect(html).toContain('1–&lt;2 units');expect(html).toContain('1 work units');
 });
 it('marks incomplete known spend and refuses an unsupported unmerged-spend percentage',()=>{
  const missing={...spend,merged:{...spend.merged,missing_records:1},total_usd:null,unmerged_share:null};
  const html=renderToStaticMarkup(<EfficiencyTimeline series={[{...series[0],spend:null,outcomes:missing}]} spend={missing} buckets={['1–<2']} initialView="spend" success="merged"/>);
  expect(html).toContain('data-incomplete="true"');expect(html).toContain('1 unpriced records');expect(html).not.toContain('% of spend');
 });
 it('renders median, tail, unsuccessful and unknown markers without calling unknown outcomes failures',()=>{
  const html=renderToStaticMarkup(<CostSpread distribution={{priced:4,unpriced:1,median:5,p90:12,unsuccessful_costs:[15],unknown_costs:[8]}} color="blue" maximum={20}/>);
  expect(html).toContain('90th percentile $12.00');expect(html).toContain('data-unsuccessful-cost="15"');expect(html).toContain('data-unknown-cost="8"');expect(html).toContain('1 unpriced');
 });
});
