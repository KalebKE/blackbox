/** Recover original Claude billing counters from the retained native meter, never its shadow dollars. */
import fs from 'node:fs';import path from 'node:path';import os from 'node:os';
import {paths} from '../src/lib/config';import {withLegacyEventsDb} from '../src/lib/db';
import {openStore,withStore,insertUsageEvents,type UsageEventRow} from '../src/lib/store';
import {classify} from '../src/lib/ingest/attribution';import {resolve as resolveTags} from '../src/lib/tags';
import {crewPathSuffix} from '../src/lib/ingest/attribution';import {taskFromPath} from './link-crew-pr-history';
import {addLinks,hash} from '../src/lib/deliveries/ledger';import type {DeliveryLink} from '../src/lib/deliveries/types';
export interface MeterMessage {dedup_id:string;ts:number|null;cwd:string|null;work_item_id:string|null;repo_id:string|null;model:string;input_tokens:number;output_tokens:number;cache_read_tokens:number;cache_creation_tokens:number}
export function meterEvent(r:MeterMessage):UsageEventRow|null {
 if(!/^msg_[\w-]+:req_[\w-]+$/.test(r.dedup_id)||!r.model||r.model==='<synthetic>'||!r.ts||r.ts<=0)return null;
 const attr=classify(r.cwd,'claude');
 const row:UsageEventRow={ts:new Date(r.ts*1000).toISOString(),source:r.work_item_id?'skeleton-crew':attr.source,lane:r.work_item_id?'pipeline':attr.lane,agent:'claude-code',model:r.model,session_id:null,project:r.repo_id??attr.project,
  input_tokens:r.input_tokens,output_tokens:r.output_tokens,cache_read_tokens:r.cache_read_tokens,cache_write_tokens:r.cache_creation_tokens,cache_write_1h_tokens:0,reasoning_tokens:0,cost_usd_reported:null,
  work_ref:r.work_item_id??attr.work_ref,raw_ref:'skeleton-crew:usage_messages',cwd:r.cwd,dedup_key:'claude:'+r.dedup_id};
 for(const key of ['input_tokens','output_tokens','cache_read_tokens','cache_write_tokens'] as const)if(!Number.isSafeInteger(row[key])||row[key]!<0)return null;
 row.tags=resolveTags({source:row.source,model:row.model,project:row.project,cwd:row.cwd},null);return row;
}
export function recoverMessages(rows:MeterMessage[],storePath?:string){
 return withStore(db=>{const known=new Set((db.prepare("SELECT dedup_key FROM usage_events WHERE dedup_key LIKE 'claude:%'").all() as {dedup_key:string}[]).map(r=>r.dedup_key));let inserted=0,invalid=0,existing=0;let batch:UsageEventRow[]=[];
  const flush=()=>{if(batch.length){inserted+=db.transaction(()=>insertUsageEvents(db,batch)).immediate();batch=[];}};
  for(const r of rows){if(known.has('claude:'+r.dedup_id)){existing++;continue;}const event=meterEvent(r);if(!event){invalid++;continue;}known.add(event.dedup_key);batch.push(event);if(batch.length>=1000)flush();}flush();
  return {inserted,existing,invalid};
 },storePath);
}
async function main(){
 const dir=path.join(os.homedir(),'.blackbox/backfills');fs.mkdirSync(dir,{recursive:true,mode:0o700});
 const data=withLegacyEventsDb(db=>({rows:db.prepare("SELECT dedup_id,ts,cwd,work_item_id,repo_id,model,input_tokens,output_tokens,cache_read_tokens,cache_creation_tokens FROM usage_messages WHERE vendor='claude'").all() as MeterMessage[],tasks:new Set((db.prepare('SELECT work_item_id FROM work_item_status UNION SELECT work_item_id FROM work_item_summary').all() as {work_item_id:string}[]).map(r=>r.work_item_id))}));
 const sourceHash=hash(data.rows),pathTasks=new Map<string,string|null>();let pathRecovered=0;
 const rows=data.rows.map(r=>{if(r.work_item_id||!r.cwd)return r;if(!pathTasks.has(r.cwd))pathTasks.set(r.cwd,taskFromPath(crewPathSuffix(r.cwd),data.tasks));const wi=pathTasks.get(r.cwd);if(wi){pathRecovered++;return {...r,work_item_id:wi};}return r;});
 if(!process.argv.includes('--links-only')){const db=openStore();try{const backup=path.join(os.homedir(),'.blackbox/backups',`before-meter-usage-recovery-${Date.now()}.db`);await db.backup(backup);console.log(JSON.stringify({backup_complete:true,source_records:rows.length}));}finally{db.close();}}
 const result=process.argv.includes('--links-only')?{inserted:0,existing:rows.length,invalid:0}:recoverMessages(rows);
 const targets=withStore(db=>{const map=new Map<string,Set<string>>();for(const r of db.prepare("SELECT source_key,delivery_id FROM delivery_links WHERE kind='work-ref'").all() as {source_key:string;delivery_id:string}[]){const ids=map.get(r.source_key)??new Set<string>();ids.add(r.delivery_id);map.set(r.source_key,ids);}return map;});
 const links:DeliveryLink[]=[];for(const r of rows){if(!r.work_item_id||!meterEvent(r))continue;for(const delivery_id of targets.get(r.work_item_id)??[])links.push({kind:'usage-event',source_key:'claude:'+r.dedup_id,delivery_id});}
 for(let start=0;start<links.length;start+=1000)addLinks(links.slice(start,start+1000));
 const report=JSON.stringify({created_at:new Date().toISOString(),source:paths.legacyEventsDb()+'#usage_messages',source_hash:sourceHash,...result,path_recovered_requests:pathRecovered,request_links:links.length,PRs:new Set(links.map(l=>l.delivery_id)).size,notes:'Original request IDs and token counters only. No session/effort or paid dollars inferred. Meter cache creation has no TTL breakout; API-equivalent uses base cache-write reference rates.'},null,2);
 const latest=path.join(dir,'crew-meter-recovery.json');if(fs.existsSync(latest))fs.copyFileSync(latest,path.join(dir,`crew-meter-recovery-before-${Date.now()}.json`));fs.writeFileSync(latest,report,{mode:0o600});
 console.log(JSON.stringify({complete:true,...result,path_recovered_requests:pathRecovered,request_links:links.length,PRs:new Set(links.map(l=>l.delivery_id)).size}));
}
if(process.argv[1]?.endsWith('recover-crew-usage-history.ts'))main().catch(e=>{console.error(e instanceof Error?e.message:'Usage recovery failed');process.exitCode=1;});
