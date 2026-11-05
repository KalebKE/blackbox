import fs from 'node:fs';
import path from 'node:path';
import { afterEach,beforeEach,describe,expect,it } from 'vitest';
import { tmpDir } from '../../helpers/tmp';
import { withStore,upsertWorkUnit,insertUsageEvents } from '@/lib/store';
import { importBackfill,runBackfill,backfillStatus,resumeBackfill } from '@/lib/deliveries/backfill';
import { assessFixed,containsCredential,stripDeclaredEstimates } from '@/lib/deliveries/fixed-assessor';
import { addLink,reconcileWorkRefs,rebuildDeliveries } from '@/lib/deliveries/ledger';
import { deliveryDashboard } from '@/lib/deliveries/economics';
import { cfg,pr,assessment } from './fixtures';
let temp:ReturnType<typeof tmpDir>,store:string,directory:string;
const config={...cfg,assessor:{...cfg.assessor,rubric_mode:'project-guide-v1' as const,provider:'deepinfra' as const}};
const result={...assessment,complexity_points:2,uncertainties:[],work_breakdown:[{concern:'Cache lookup and regression verification',category:'production'}]};
beforeEach(()=>{temp=tmpDir('pr-backfill');store=path.join(temp.dir,'store.db');directory=path.join(temp.dir,'input');fs.mkdirSync(path.join(directory,'snapshots'),{recursive:true});});
afterEach(()=>temp.cleanup());
function prepared(p=pr()){fs.writeFileSync(path.join(directory,'snapshots',p.id.replaceAll(':','-')+'.json'),JSON.stringify({snapshot:p,work_refs:['app@'+p.merge_sha?.slice(0,12)]}));}
const fetcher:typeof fetch=async()=>Response.json({model:'resolved-qwen',choices:[{message:{content:JSON.stringify(result)}}],usage:{prompt_tokens:100,completion_tokens:100,estimated_cost:.001}});
describe('PR historical reassessment',()=>{
 it('can prioritize attributed PRs within the same budget and frozen job identities',async()=>{
  prepared();prepared(pr(2));const run=importBackfill(directory,{cfg:config,storePath:store});
  await runBackfill(run.run_id,{cfg:config,storePath:store,concurrency:1,maxJobs:1,priorityGroupIds:[pr(2).id],fetcher});
  withStore(db=>expect(db.prepare("SELECT group_id FROM delivery_backfill_jobs WHERE state='complete'").all()).toEqual([{group_id:pr(2).id}]),store);
 });
 it('resumes through a declared provider alias without rerunning completed assessments and accounts for actual route cost',async()=>{
  prepared();prepared(pr(2));const run=importBackfill(directory,{cfg:config,storePath:store});
  await runBackfill(run.run_id,{cfg:config,storePath:store,concurrency:1,maxJobs:1,fetcher});
  const routed={...config,assessor:{...config.assessor,route:{provider:'openrouter' as const,canonical_model:config.assessor.model!,model:'qwen/alias',key:'private-route-key',provider_only:['deepinfra'],input_per_million:.3,output_per_million:1}}};
  let calls=0;
  const final=await runBackfill(run.run_id,{cfg:routed,storePath:store,concurrency:1,fetcher:async(url,init)=>{calls++;expect(url).toContain('openrouter');const body=JSON.parse(String(init?.body));expect(body.model).toBe('qwen/alias');expect(body.provider.only).toEqual(['deepinfra']);return Response.json({model:'qwen/alias',provider:'DeepInfra',choices:[{message:{content:JSON.stringify(result)}}],usage:{prompt_tokens:100,completion_tokens:100,cost:.003}});}});
  expect(calls).toBe(1);expect(final.counts).toEqual([{state:'complete',n:2}]);expect(final.run?.budget_used_usd).toBeCloseTo(.004);
  withStore(db=>{const row=db.prepare("SELECT usage_json FROM delivery_assessments WHERE json_extract(usage_json,'$.provider')='openrouter'").get() as {usage_json:string};expect(JSON.parse(row.usage_json)).toMatchObject({provider:'openrouter',resolved_provider:'DeepInfra',profile_provider:'deepinfra'});expect(db.prepare('SELECT protocol_json FROM delivery_backfill_runs').get()).not.toEqual(expect.objectContaining({protocol_json:expect.stringContaining('private-route-key')}));},store);
 });
 it('counts one PR for repeated imports, preserves legacy points, and resumes without new paid calls',async()=>{
  prepared();
  withStore(db=>{upsertWorkUnit(db,{source:'git',ref:'app@'+pr().merge_sha?.slice(0,12),project:'app',points:8,title:'old size score'});insertUsageEvents(db,[{dedup_key:'native',work_ref:'app@'+pr().merge_sha?.slice(0,12),source:'cli',model:'a',cost_usd_reported:3}]);},store);
  const first=importBackfill(directory,{cfg:config,storePath:store});
  importBackfill(directory,{runId:first.run_id,cfg:config,storePath:store});
  let calls=0;const client:typeof fetch=async(...args)=>{calls++;return fetcher(...args);};
  await runBackfill(first.run_id,{cfg:config,storePath:store,fetcher:client,concurrency:2});
  await runBackfill(first.run_id,{cfg:config,storePath:store,fetcher:client,concurrency:2});
  expect(calls).toBe(1);expect(backfillStatus(first.run_id,store).counts).toEqual([{state:'complete',n:1}]);
  withStore(db=>expect(db.prepare('SELECT points FROM work_units').get()).toEqual({points:8}),store);
  const dashboard=deliveryDashboard({cfg:config,storePath:store});expect(dashboard.deliveries).toHaveLength(1);
  expect(dashboard.deliveries[0].assessment?.complexity_points).toBe(2);expect(dashboard.deliveries[0].costs.charged_usd.total_usd).toBe(3);
 });
 it('audits and rebuilds corrected commit-to-PR attribution without reviving revoked links',()=>{
  prepared();importBackfill(directory,{cfg:config,storePath:store});
  const link={kind:'work-ref' as const,source_key:'wrong@reference',delivery_id:pr().id};addLink(link,store);
  expect(reconcileWorkRefs([],store,['app@'+pr().merge_sha?.slice(0,12),'wrong@reference'])).toBe(2);addLink(link,store);addLink(link,store);
  rebuildDeliveries(store);
  withStore(db=>expect(db.prepare('SELECT source_key FROM delivery_links').all()).toEqual([{source_key:'wrong@reference'}]),store);
 });
 it('does not spend or credit nonmerged PRs, and keeps incomplete evidence visible',async()=>{
  prepared(pr(1,{merged_at:null,merge_sha:null}));prepared(pr(2,{context_complete:false,sync_errors:['Local diff unavailable']}));
  const run=importBackfill(directory,{cfg:config,storePath:store});let calls=0;
  const state=await runBackfill(run.run_id,{cfg:config,storePath:store,fetcher:async()=>{calls++;return fetcher('');}});
  expect(calls).toBe(0);expect(state.counts).toEqual([{state:'unavailable',n:1}]);
 });
 it('assesses failed task scope when explicitly included, without delivery credit',async()=>{
  prepared(pr(1,{merged_at:null,merge_sha:null}));const run=importBackfill(directory,{includeFailed:true,cfg:config,storePath:store});
  importBackfill(directory,{includeFailed:true,runId:run.run_id,cfg:config,storePath:store});
  const state=await runBackfill(run.run_id,{cfg:config,storePath:store,fetcher});expect(state.counts).toEqual([{state:'complete',n:1}]);
  const d=deliveryDashboard({cfg:config,storePath:store}).deliveries[0];expect(d.tier).toBe('failed');expect(d.assessment?.complexity_points).toBe(2);
 });
 it('makes recovered local evidence eligible without duplicating the PR job',async()=>{
  prepared(pr(1,{context_complete:false}));const run=importBackfill(directory,{cfg:config,storePath:store});
  prepared(pr(1,{context_complete:true,synced_at:'2026-11-10T00:01:00Z'}));importBackfill(directory,{runId:run.run_id,cfg:config,storePath:store});
  const state=await runBackfill(run.run_id,{cfg:config,storePath:store,fetcher});expect(state.counts).toEqual([{state:'complete',n:1}]);
 });
 it('requeues an incomplete assessment only when recovered evidence changes its input',async()=>{
  prepared(pr(1,{body:'large context '.repeat(20000)}));const run=importBackfill(directory,{cfg:config,storePath:store});
  await runBackfill(run.run_id,{cfg:config,storePath:store,fetcher});expect(backfillStatus(run.run_id,store).counts).toEqual([{state:'incomplete',n:1}]);
  importBackfill(directory,{runId:run.run_id,cfg:config,storePath:store});expect(backfillStatus(run.run_id,store).counts).toEqual([{state:'incomplete',n:1}]);
  prepared(pr(1,{synced_at:'2026-11-10T00:01:00Z'}));importBackfill(directory,{runId:run.run_id,cfg:config,storePath:store});
  await runBackfill(run.run_id,{cfg:config,storePath:store,fetcher});expect(backfillStatus(run.run_id,store).counts).toEqual([{state:'complete',n:1}]);
 });
 it('does not regress job evidence when an older snapshot directory is replayed',async()=>{
  const old=pr(1,{body:'old evidence'});prepared(old);const run=importBackfill(directory,{cfg:config,storePath:store});
  const newer=pr(1,{body:'repaired evidence',synced_at:'2026-11-11T00:00:00Z'});prepared(newer);importBackfill(directory,{runId:run.run_id,cfg:config,storePath:store});
  await runBackfill(run.run_id,{cfg:config,storePath:store,fetcher:async()=>Response.json({choices:[{message:{content:JSON.stringify({...result,missing_information:['Missing source implementation']})}}],usage:{prompt_tokens:100,completion_tokens:100,estimated_cost:.001}})});
  const before=withStore(db=>db.prepare('SELECT input_hash,state FROM delivery_backfill_jobs').get(),store);
  prepared(old);importBackfill(directory,{runId:run.run_id,cfg:config,storePath:store});
  expect(withStore(db=>db.prepare('SELECT input_hash,state FROM delivery_backfill_jobs').get(),store)).toEqual(before);
 });
 it('reserves budget before any request and leaves blocked work queued',async()=>{
  prepared();const run=importBackfill(directory,{cfg:config,storePath:store,budget:.00001});let calls=0;
  const state=await runBackfill(run.run_id,{cfg:config,storePath:store,fetcher:async()=>{calls++;return fetcher('');}});
  expect(calls).toBe(0);expect(state.run?.state).toBe('budget-exhausted');expect(state.counts).toEqual([{state:'queued',n:1}]);
 });
 it('retries a transient provider failure and includes both attempt records',async()=>{
  prepared();const run=importBackfill(directory,{cfg:config,storePath:store});let calls=0;
  const state=await runBackfill(run.run_id,{cfg:config,storePath:store,concurrency:1,fetcher:async()=>{calls++;return calls===1?Response.json({error:'unavailable'},{status:503}):fetcher('');}});
  expect(calls).toBe(2);expect(state.counts).toEqual([{state:'complete',n:1}]);expect(state.api_cost?.unknown).toBe(1);
  withStore(db=>expect(db.prepare('SELECT COUNT(*) AS n FROM delivery_assessments').get()).toEqual({n:2}),store);
 });
 it('stops further queue claims when provider credit is exhausted',async()=>{
  prepared();prepared(pr(2));const run=importBackfill(directory,{cfg:config,storePath:store});let calls=0;
  const state=await runBackfill(run.run_id,{cfg:config,storePath:store,concurrency:1,fetcher:async()=>{calls++;return Response.json({error:'insufficient credits'},{status:402});}});
  expect(calls).toBe(1);expect(state.run?.state).toBe('credit-error');expect(state.run?.budget_used_usd).toBe(0);
 });
 it('explicitly retries exhausted transient errors without resetting attempts, evidence failures, or the budget',async()=>{
  prepared();prepared(pr(2));prepared(pr(3));const run=importBackfill(directory,{cfg:config,storePath:store,budget:40});
  withStore(db=>{
   db.prepare("UPDATE delivery_backfill_jobs SET state='incomplete',attempts=2,error='assessor HTTP 429' WHERE group_id=?").run(pr().id);
   db.prepare("UPDATE delivery_backfill_jobs SET state='incomplete',attempts=1,error='Assessor reported blocking context gaps' WHERE group_id=?").run(pr(2).id);
   db.prepare("UPDATE delivery_backfill_jobs SET state='complete',attempts=1 WHERE group_id=?").run(pr(3).id);
  },store);
  resumeBackfill(run.run_id,undefined,store);expect(backfillStatus(run.run_id,store).counts).toContainEqual({state:'incomplete',n:2});
  const resumed=resumeBackfill(run.run_id,undefined,store,true);expect(resumed.run?.budget_usd).toBe(40);
  expect(resumed.counts).toEqual([{state:'complete',n:1},{state:'incomplete',n:1},{state:'queued',n:1}]);
  withStore(db=>expect(db.prepare('SELECT attempts FROM delivery_backfill_jobs WHERE group_id=?').get(pr().id)).toEqual({attempts:2}),store);
  const done=await runBackfill(run.run_id,{cfg:config,storePath:store,fetcher});expect(done.counts).toEqual([{state:'complete',n:2},{state:'incomplete',n:1}]);
  withStore(db=>expect(db.prepare("SELECT COUNT(*) n FROM delivery_events WHERE kind='backfill-transient-retry'").get()).toEqual({n:1}),store);
 });
 it('removes declared estimates and prevents credential-bearing evidence from leaving the host',async()=>{
  expect(stripDeclaredEstimates('## Estimate\n13 points\nseveral notes\n## Requirements\nKeep behavior')).toBe('## Requirements\nKeep behavior');
  expect(containsCredential('github_pat_'+'a'.repeat(40))).toBe(true);
  let calls=0;const row=await assessFixed([pr(1,{body:'github_pat_'+'a'.repeat(40)})],config,async()=>{calls++;return fetcher('');});
  expect(calls).toBe(0);expect(row.error).toContain('credential');
 });
});
