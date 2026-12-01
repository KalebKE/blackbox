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
 it('names the in-progress period on every timeline instead of its start date',()=>{
  const weeks:TimelinePoint[]=[series[0],{...series[0],week:'2026-11-09',href:'/?period=2026-11-09'}];
  for(const view of ['efficiency','spend','work'] as const){
   const html=renderToStaticMarkup(<EfficiencyTimeline series={weeks} spend={spend} buckets={['1–<2']} initialView={view} success="merged" current={{week:'2026-11-09',label:'This week'}}/>);
   expect(html).toContain('>This week</text>');expect(html).not.toContain('>11/9</text>');expect(html).toContain('>11/2</text>');
  }
  expect(render('spend')).not.toContain('This week');
 });
 it('overlays delivered work units on a right axis of the spend-by-outcome chart',()=>{
  const weeks:TimelinePoint[]=[
   {...series[0],work:[{bucket:'1–<2',work_units:4,deliveries:2}]},
   {...series[0],week:'2026-11-09',href:'/?period=2026-11-09',n:0,outcomes:null,work:[]},
   {...series[0],week:'2026-11-16',href:'/?period=2026-11-16',unscored:1,work:[{bucket:'1–<2',work_units:10,deliveries:3}]},
  ];
  const html=renderToStaticMarkup(<EfficiencyTimeline series={weeks} spend={spend} buckets={['1–<2']} initialView="efficiency" success="merged"/>);
  const chart=html.slice(html.indexOf('aria-label="Spend by merge outcome"'));
  expect(chart).toContain('Work units delivered');
  // Right-axis ceiling and gridline labels for work units, not dollars.
  expect(chart).toMatch(/<text[^>]*data-axis="work"[^>]*>10<\/text>/);
  // Two measured periods; the empty week has no point and breaks nothing it can't measure.
  expect(chart.match(/data-work-point/g)).toHaveLength(2);
  expect(chart).toContain('4 work units delivered');
  expect(chart).toContain('≥ 10 work units delivered');
 });
 it('keeps the first bar clear of the left-axis labels',()=>{
  const weeks:TimelinePoint[]=Array.from({length:25},(_,i)=>({...series[0],week:new Date(Date.UTC(2026,5,15+7*i)).toISOString().slice(0,10),href:`/?period=${i}`}));
  const html=renderToStaticMarkup(<EfficiencyTimeline series={weeks} spend={spend} buckets={['1–<2']} initialView="work" success="merged"/>);
  const chart=html.slice(html.indexOf('aria-label="Spend by merge outcome"'));
  // Axis labels end at x=53 (left 62 minus 9); every bar must start at or right of the plot's left edge.
  const bars=[...chart.matchAll(/<rect x="([\d.]+)"[^>]*data-series=/g)].map(m=>Number(m[1]));
  expect(bars.length).toBeGreaterThan(0);
  expect(Math.min(...bars)).toBeGreaterThanOrEqual(62);
 });
});
