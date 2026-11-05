import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { withStore } from '../store';
import { assessGroup, assessmentHash, assessorConfiguration } from './assessor';
import { deliveryConfig, assessorExecution, publicAssessor, type DeliveryConfig } from './config';
import { addLink, membersOf, hash, saveSnapshot, reconcileWorkRefs } from './ledger';
import type { DeliveryLink, PullRequestSnapshot } from './types';
import type { Fetcher } from './github';

type Run={id:string;configuration:string;protocol_json:string;budget_usd:number;budget_used_usd:number;state:string;created_at:string;updated_at:string};
type Job={id:string;run_id:string;group_id:string;input_hash:string;lease_token:string;attempts:number};
export function importBackfill(directory:string,opts:{runId?:string;budget?:number;reconcileAllWorkRefs?:boolean;includeFailed?:boolean;cfg?:DeliveryConfig;storePath?:string}={}){
 const cfg=opts.cfg??deliveryConfig();if(cfg.assessor.rubric_mode!=='project-guide-v1')throw new Error('Select project-guide-v1 for historical reassessment');
 const runId=opts.runId??crypto.randomUUID(),configuration=assessorConfiguration(cfg),now=new Date().toISOString();
 const settings=publicAssessor(cfg.assessor);
 withStore(db=>{const prior=db.prepare('SELECT * FROM delivery_backfill_runs WHERE id=?').get(runId) as Run|undefined;
  if(prior&&prior.configuration!==configuration)throw new Error('Backfill configuration changed; create a new version');
  if(!prior)db.prepare("UPDATE delivery_backfill_runs SET state='superseded' WHERE configuration<>? AND state IN ('ready','running')").run(configuration);
  if(!prior)db.prepare('INSERT INTO delivery_backfill_runs(id,created_at,updated_at,configuration,protocol_json,budget_usd,state) VALUES (?,?,?,?,?,?,?)')
   .run(runId,now,now,configuration,JSON.stringify({assessor:settings,input_directory:path.resolve(directory),unit:'GitHub PR',pricing:'current assessment overhead; historical coding prices unchanged'}),opts.budget??30,'ready');
 },opts.storePath);
 let imported=0,queued=0,unavailable=0;const expectedLinks:DeliveryLink[]=[];
 withStore(db=>{db.pragma('busy_timeout = 30000');
 for(const file of fs.readdirSync(path.join(directory,'snapshots')).filter(f=>f.endsWith('.json'))){
  const item=JSON.parse(fs.readFileSync(path.join(directory,'snapshots',file),'utf8')) as {snapshot:PullRequestSnapshot;work_refs:string[]};
  saveSnapshot(item.snapshot,opts.storePath);
  // A frozen input directory may predate a repaired/redacted snapshot. Jobs
  // must follow the accepted ledger projection, never the rejected stale file.
  const pr=withStore(db=>JSON.parse((db.prepare('SELECT snapshot_json FROM deliveries WHERE id=?').get(item.snapshot.id) as {snapshot_json:string}).snapshot_json) as PullRequestSnapshot,opts.storePath);
  for(const ref of item.work_refs){const link:DeliveryLink={kind:'work-ref',source_key:ref,delivery_id:pr.id};expectedLinks.push(link);addLink(link,opts.storePath);}imported++;
  if(pr.state!=='closed'||(!pr.merged_at&&!opts.includeFailed)||pr.base_branch!==pr.delivery_branch)continue;
  const fingerprint=assessmentHash([pr]);
  withStore(db=>{const complete=db.prepare("SELECT id FROM delivery_assessments WHERE group_id=? AND input_hash=? AND configuration=? AND status='complete' ORDER BY rowid DESC LIMIT 1").get(pr.id,fingerprint,configuration) as {id:string}|undefined;
   const state=complete?'complete':pr.context_complete===false?'unavailable':'queued';
   const changed=db.prepare(`INSERT INTO delivery_backfill_jobs(id,run_id,group_id,input_hash,state,assessment_id,error,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(run_id,group_id) DO UPDATE SET input_hash=excluded.input_hash,state=excluded.state,assessment_id=excluded.assessment_id,error=excluded.error,updated_at=excluded.updated_at WHERE excluded.state='queued' AND (delivery_backfill_jobs.state='unavailable' OR (delivery_backfill_jobs.state IN ('incomplete','queued') AND delivery_backfill_jobs.input_hash<>excluded.input_hash))`)
    .run(hash([runId,pr.id,fingerprint]),runId,pr.id,fingerprint,state,complete?.id??null,state==='unavailable'?(pr.sync_errors??[]).join('; '):null,now,now).changes;
   if(changed&&state==='queued')queued++;if(changed&&state==='unavailable')unavailable++;
  },opts.storePath);
 }
 },opts.storePath);
 reconcileWorkRefs(expectedLinks,opts.storePath,opts.reconcileAllWorkRefs?withStore(db=>(db.prepare("SELECT DISTINCT source_key FROM delivery_links WHERE kind='work-ref'").all() as {source_key:string}[]).map(r=>r.source_key),opts.storePath):undefined);
 if(queued)withStore(db=>db.prepare("UPDATE delivery_backfill_runs SET state=CASE WHEN state='done' THEN 'ready' ELSE state END,updated_at=? WHERE id=?").run(new Date().toISOString(),runId),opts.storePath);
 return {run_id:runId,imported_prs:imported,new_jobs:queued,unavailable};
}
function claim(runId:string,storePath?:string,priorityGroupIds:string[]=[]):Job|null{
 return withStore(db=>db.transaction(()=>{const now=new Date().toISOString();
  const run=db.prepare('SELECT state FROM delivery_backfill_runs WHERE id=?').get(runId) as {state:string}|undefined;
  if(!run||!['ready','running'].includes(run.state))return null;
  const job=db.prepare("SELECT * FROM delivery_backfill_jobs WHERE run_id=? AND (state='queued' OR (state='running' AND lease_until<?)) ORDER BY CASE WHEN group_id IN (SELECT value FROM json_each(?)) THEN 0 ELSE 1 END,created_at,id LIMIT 1").get(runId,now,JSON.stringify(priorityGroupIds)) as Job|undefined;if(!job)return null;
  const token=crypto.randomUUID();db.prepare("UPDATE delivery_backfill_jobs SET state='running',attempts=attempts+1,lease_token=?,lease_until=?,updated_at=? WHERE id=?")
   .run(token,new Date(Date.now()+300000).toISOString(),now,job.id);
  db.prepare("UPDATE delivery_backfill_runs SET state='running',updated_at=? WHERE id=?").run(now,runId);
  return {...job,lease_token:token,attempts:job.attempts+1};
 }).immediate(),storePath);
}
export async function runBackfill(runId:string,opts:{cfg?:DeliveryConfig;storePath?:string;fetcher?:Fetcher;concurrency?:number;maxJobs?:number;priorityGroupIds?:string[];onProgress?:(n:number)=>void;shouldStop?:()=>boolean}={}){
 const current=opts.cfg??deliveryConfig();const run=withStore(db=>db.prepare('SELECT * FROM delivery_backfill_runs WHERE id=?').get(runId) as Run|undefined,opts.storePath);
 if(!run)throw new Error('Unknown backfill run');if(run.configuration!==assessorConfiguration(current))throw new Error('Assessor settings changed; start a new backfill version');
 const cfg={...current,assessor:{...JSON.parse(run.protocol_json).assessor,key:current.assessor.key,route:current.assessor.route}} as DeliveryConfig;
 const a=assessorExecution(cfg.assessor);if(a.input_per_million===undefined||a.output_per_million===undefined)throw new Error('Exact input/output rates are required for a bounded backfill');
 let assigned=0,finished=0,cooldownUntil=0;
 const concurrency=opts.concurrency??8;if(!Number.isInteger(concurrency)||concurrency<1||concurrency>24)throw new Error('concurrency must be 1..24');
 async function worker(){while(assigned<(opts.maxJobs??Infinity)&&!opts.shouldStop?.()){
  if(Date.now()<cooldownUntil)await new Promise(resolve=>setTimeout(resolve,Math.min(15000,cooldownUntil-Date.now())));
  if(opts.shouldStop?.())break;
  assigned++;const job=claim(runId,opts.storePath,opts.priorityGroupIds);if(!job)break;
  let assessmentId:string|null=null,error:string|null=null,state='incomplete';
  const renew=setInterval(()=>withStore(db=>{db.prepare("UPDATE delivery_backfill_jobs SET lease_until=?,updated_at=? WHERE id=? AND lease_token=? AND state='running'").run(new Date(Date.now()+300000).toISOString(),new Date().toISOString(),job.id,job.lease_token);db.prepare('UPDATE delivery_backfill_runs SET updated_at=? WHERE id=?').run(new Date().toISOString(),runId);},opts.storePath),30000);
  try{
   const members=withStore(db=>membersOf(db,job.group_id),opts.storePath);
   if(!members||assessmentHash(members)!==job.input_hash)throw new Error('PR evidence changed; re-import as a new assessment version');
   const meter:Fetcher=async(url,init)=>{
    const body=JSON.parse(String(init?.body));const maximum=(Buffer.byteLength(String(init?.body))*a.input_per_million!+(body.max_tokens??body.max_completion_tokens??a.max_output_tokens)*a.output_per_million!)/1e6;
    const allowed=withStore(db=>db.transaction(()=>{const active=db.prepare('SELECT * FROM delivery_backfill_runs WHERE id=?').get(runId) as Run;
     if(active.budget_used_usd+maximum>active.budget_usd){db.prepare("UPDATE delivery_backfill_runs SET state='budget-exhausted',updated_at=? WHERE id=?").run(new Date().toISOString(),runId);return false;}
     db.prepare('UPDATE delivery_backfill_runs SET budget_used_usd=budget_used_usd+?,updated_at=? WHERE id=?').run(maximum,new Date().toISOString(),runId);
     db.prepare('UPDATE delivery_backfill_jobs SET reserved_usd=reserved_usd+? WHERE id=? AND lease_token=?').run(maximum,job.id,job.lease_token);return true;
    }).immediate(),opts.storePath);if(!allowed){const blocked=new Error('Backfill estimated-cost budget exhausted');blocked.name='BackfillBudgetError';throw blocked;}
    const response=await (opts.fetcher??fetch)(url,init);
    if(response.status===429)cooldownUntil=Date.now()+15000;
    const raw=await response.clone().json().catch(()=>null) as {usage?:{estimated_cost?:number;cost?:number;prompt_tokens?:number;completion_tokens?:number}}|null;
    let billed:number|null=null;const u=raw?.usage;
    const reported=a.provider==='deepinfra'?u?.estimated_cost:a.provider==='openrouter'?u?.cost:undefined;
    if(typeof reported==='number'&&Number.isFinite(reported)&&reported>=0)billed=reported;
    else if(typeof u?.prompt_tokens==='number'&&typeof u?.completion_tokens==='number')billed=(u.prompt_tokens*a.input_per_million!+u.completion_tokens*a.output_per_million!)/1e6;
    if([400,401,402,403,404,429].includes(response.status))billed=0;
    if(billed!==null)withStore(db=>{db.prepare('UPDATE delivery_backfill_runs SET budget_used_usd=MAX(0,budget_used_usd-?+?) WHERE id=?').run(maximum,billed,runId);db.prepare('UPDATE delivery_backfill_jobs SET reserved_usd=MAX(0,reserved_usd-?+?) WHERE id=? AND lease_token=?').run(maximum,billed,job.id,job.lease_token);},opts.storePath);
    if([401,402,403,404].includes(response.status))withStore(db=>db.prepare('UPDATE delivery_backfill_runs SET state=? WHERE id=?').run(response.status===402?'credit-error':response.status===404?'provider-error':'credential-error',runId),opts.storePath);
    return response;
   };
   const row=await assessGroup(job.group_id,{cfg,storePath:opts.storePath,fetcher:meter,backfillRunId:runId,backfillJobId:job.id});assessmentId=row.id;error=row.error;state=row.status;
   if(row.error?.includes('budget exhausted'))state='queued';
   else if(row.error&&job.attempts<2&&/HTTP (429|500|502|503|504)|timeout|fetch failed|aborted/i.test(row.error))state='queued';
  }catch(e){error=e instanceof Error?e.message.slice(0,300):'Backfill failed';}
  finally{clearInterval(renew);}
  withStore(db=>db.prepare('UPDATE delivery_backfill_jobs SET state=?,assessment_id=?,error=?,lease_until=NULL,updated_at=? WHERE id=? AND lease_token=? AND state=\'running\'').run(state,assessmentId,error,new Date().toISOString(),job.id,job.lease_token),opts.storePath);
  finished++;opts.onProgress?.(finished);
 }}
 await Promise.all(Array.from({length:concurrency},()=>worker()));
 withStore(db=>{const pending=db.prepare("SELECT 1 FROM delivery_backfill_jobs WHERE run_id=? AND state IN ('queued','running') LIMIT 1").get(runId);if(!pending)db.prepare("UPDATE delivery_backfill_runs SET state='done',updated_at=? WHERE id=? AND state IN ('running','ready')").run(new Date().toISOString(),runId);else if(!db.prepare("SELECT 1 FROM delivery_backfill_jobs WHERE run_id=? AND state='running' LIMIT 1").get(runId))db.prepare("UPDATE delivery_backfill_runs SET state='ready',updated_at=? WHERE id=? AND state='running'").run(new Date().toISOString(),runId);},opts.storePath);
 return backfillStatus(runId,opts.storePath);
}
export function resumeBackfill(runId:string,budget?:number,storePath?:string,retryTransient=false){
 withStore(db=>db.transaction(()=>{
  const run=db.prepare('SELECT * FROM delivery_backfill_runs WHERE id=?').get(runId) as Run|undefined;if(!run)throw new Error('Unknown backfill run');
  const limit=budget??run.budget_usd;if(!Number.isFinite(limit)||limit<=0||limit<run.budget_used_usd)throw new Error('Budget must cover already reserved/spent API cost');
  db.prepare("UPDATE delivery_backfill_runs SET state='ready',budget_usd=?,updated_at=? WHERE id=?").run(limit,new Date().toISOString(),runId);
  db.prepare("UPDATE delivery_backfill_jobs SET state='queued',error=NULL WHERE run_id=? AND state='incomplete' AND (error LIKE '%HTTP 401%' OR error LIKE '%HTTP 402%' OR error LIKE '%HTTP 403%' OR error LIKE '%HTTP 404%')").run(runId);
  if(retryTransient){
   const transient=db.prepare("SELECT id,error,attempts FROM delivery_backfill_jobs WHERE run_id=? AND state='incomplete'").all(runId) as {id:string;error:string|null;attempts:number}[];
   const retry=transient.filter(j=>j.error&&/HTTP (429|500|502|503|504)|timeout|fetch failed|aborted/i.test(j.error));
   for(const job of retry)db.prepare("UPDATE delivery_backfill_jobs SET state='queued',error=NULL,updated_at=? WHERE id=?").run(new Date().toISOString(),job.id);
   if(retry.length)db.prepare('INSERT INTO delivery_events VALUES (?,?,?,?)').run(crypto.randomUUID(),'backfill-transient-retry',new Date().toISOString(),JSON.stringify({run_id:runId,jobs:retry,budget_usd:limit}));
  }
 }).immediate(),storePath);
 return backfillStatus(runId,storePath);
}
export function backfillStatus(runId?:string,storePath?:string){return withStore(db=>{
 const run=(runId?db.prepare('SELECT * FROM delivery_backfill_runs WHERE id=?').get(runId):db.prepare('SELECT * FROM delivery_backfill_runs ORDER BY created_at DESC LIMIT 1').get()) as Run|undefined;
 if(!run)return {run:null,counts:[],projects:[],failures:[]};
 const counts=db.prepare('SELECT state,COUNT(*) AS n FROM delivery_backfill_jobs WHERE run_id=? GROUP BY state').all(run.id) as {state:string;n:number}[];
 const projects=db.prepare(`SELECT d.repo,COUNT(*) AS prs,SUM(json_extract(d.snapshot_json,'$.merged_at') IS NOT NULL) AS merged_prs,SUM(json_extract(d.snapshot_json,'$.merged_at') IS NULL) AS failed_prs,SUM(j.state='complete') AS assessed,
  SUM(CASE WHEN j.state='complete' AND json_extract(d.snapshot_json,'$.merged_at') IS NOT NULL THEN json_extract(a.result_json,'$.complexity_points') END) AS complexity_points,
  SUM(CASE WHEN j.state='complete' AND json_extract(d.snapshot_json,'$.merged_at') IS NOT NULL THEN json_extract(a.result_json,'$.expert_hours.central') END) AS expert_hours
  FROM delivery_backfill_jobs j JOIN deliveries d ON d.id=j.group_id LEFT JOIN delivery_assessments a ON a.id=j.assessment_id WHERE j.run_id=? GROUP BY d.repo ORDER BY prs DESC`).all(run.id) as {repo:string;prs:number;merged_prs:number;failed_prs:number;assessed:number;complexity_points:number|null;expert_hours:number|null}[];
 const failures=db.prepare("SELECT group_id,state,error FROM delivery_backfill_jobs WHERE run_id=? AND error IS NOT NULL ORDER BY updated_at DESC LIMIT 10").all(run.id) as {group_id:string;state:string;error:string}[];
 const api=db.prepare(`SELECT SUM(a.cost_usd) AS known_usd,SUM(a.cost_usd IS NULL) AS unknown FROM delivery_assessments a WHERE json_extract(a.usage_json,'$.backfill_run_id')=? OR a.id IN (SELECT assessment_id FROM delivery_backfill_jobs WHERE run_id=?)`).get(run.id,run.id) as {known_usd:number|null;unknown:number};
 return {run:{id:run.id,created_at:run.created_at,updated_at:run.updated_at,configuration:run.configuration,state:run.state,model:String(JSON.parse(run.protocol_json).assessor.model??'unconfigured'),provider:String(JSON.parse(run.protocol_json).assessor.provider??'compatible'),budget_usd:run.budget_usd,budget_used_usd:run.budget_used_usd},counts,projects,failures,api_cost:api};
},storePath);}
