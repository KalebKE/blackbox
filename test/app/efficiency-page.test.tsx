import {describe,it,expect,vi} from 'vitest';
import {renderToStaticMarkup} from 'react-dom/server';
import type {Fact,Snapshot} from '@/lib/deliveries/efficiency';
const state=vi.hoisted(()=>({snapshot:null as unknown}));
vi.mock('@/components/efficiency-refresh',()=>({EfficiencyRefresh:()=>null}));
vi.mock('@/lib/ingest',()=>({startBackgroundScan:vi.fn()}));
vi.mock('@/lib/deliveries/efficiency',async()=>{const a=await vi.importActual<typeof import('@/lib/deliveries/efficiency')>('@/lib/deliveries/efficiency');return {...a,readEfficiency:()=>state.snapshot,configuredProfile:()=>a.scoreProfileSchema.parse({})};});
import Page from '@/app/page';
import {startBackgroundScan} from '@/lib/ingest';
const cost={known_usd:2,total_usd:2,missing_records:0,records:1};
function fact(model:string,priced:boolean):Fact{const costs={api_equivalent_usd:priced?cost:{known_usd:0,total_usd:null,missing_records:1,records:1},charged_usd:cost,marginal_usd:cost};return {id:model,repo:'acme/app',title:model,urls:['https://github.com/acme/app/pull/1'],date:'2026-11-01T00:00:00Z',closed:true,merged:true,eligible:true,tier:'unverified',points:3,hours:4,low:2,high:6,scope:'component',type:'feature',workflow:model,workflowIncomplete:true,costs,models:[{key:model,label:model,costs}]};}
describe('efficiency model visibility',()=>{
 it('keeps Claude visible when pricing is missing without inventing a zero-cost bar',async()=>{
  const s:Snapshot={generated_at:'2026-11-04T00:00:00Z',configuration:'test',configurations:['test'],facts:[fact('gpt-test',true),fact('claude-opus-test',false)],unallocated:{charged_usd:cost,marginal_usd:cost,api_equivalent_usd:cost}};state.snapshot=s;
  const html=renderToStaticMarkup(await Page({searchParams:Promise.resolve({})}));
  expect(html).toContain('gpt-test');expect(html).toContain('claude-opus-test');expect(html).toContain('Price needed');expect(html).toContain('1 priced PRs');const models=html.slice(html.indexOf('Cheapest'),html.lastIndexOf('</section>'));expect(models).toContain('claude-opus-test');expect(models).toContain('Price needed');expect(models).toMatch(/claude-opus-test<small>Price needed[^]*?candidate-cost[^]*?<strong>—<\/strong>/);
  expect(html).toContain('Cost per work unit over time'); expect(html).toContain('Minimum success'); expect(html).toContain('ranked by cost per work unit');
  expect(html).not.toContain('Model efficiency'); expect(html).not.toContain('Workflow efficiency'); expect(html).not.toContain('Success by task size');
  expect(startBackgroundScan).toHaveBeenCalled();
 });
 it('labels the trend bucket that contains today as in progress, and only that one',async()=>{
  state.snapshot={generated_at:'2026-11-04T00:00:00Z',configuration:'test',configurations:['test'],facts:[fact('gpt-test',true)],unallocated:{charged_usd:cost,marginal_usd:cost,api_equivalent_usd:cost}} satisfies Snapshot;
  vi.useFakeTimers({toFake:['Date']});
  try{
   vi.setSystemTime(new Date('2026-11-01T18:00:00Z'));
   const html=renderToStaticMarkup(await Page({searchParams:Promise.resolve({timezone:'UTC'})}));
   expect(html).toContain('>This week</text>');
   const day=renderToStaticMarkup(await Page({searchParams:Promise.resolve({timezone:'UTC',interval:'day'})}));
   expect(day).toContain('>Today</text>');
   vi.setSystemTime(new Date('2026-11-20T18:00:00Z'));
   const later=renderToStaticMarkup(await Page({searchParams:Promise.resolve({timezone:'UTC'})}));
   expect(later).not.toContain('This week');
  }finally{vi.useRealTimers();}
 });
});
