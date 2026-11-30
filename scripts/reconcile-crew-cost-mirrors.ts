/** Audit the known Skeleton Crew native-meter export; no generic harness is implicitly deduplicated. */
import fs from 'node:fs';import path from 'node:path';import os from 'node:os';
import {withLegacyEventsDb} from '../src/lib/db';import {withStore} from '../src/lib/store';import {hash,preferNativeCosts} from '../src/lib/deliveries/ledger';
import {crewPathSuffix} from '../src/lib/ingest/attribution';import {taskFromPath} from './link-crew-pr-history';
interface Counters {input:number;output:number;cache:number;write:number;reasoning?:number|null}
interface Meter extends Counters {dedup_id:string;vendor:string;work_item_id:string|null;cwd:string|null}
/** One native identity's meter rows: a Codex session's per-model rows folded together, any other row alone. */
export interface MeterUnit extends Meter {requests:string[]}
export function covers(native:Counters|undefined,meter:Counters):boolean {
 return !!native&&(['input','output','cache','write'] as const).every(k=>native[k]>=meter[k]);
}
/** A Codex meter row id is `codex:<session>` or, for a session's later models, `codex:<session>:<model>:<effort>`. */
export function codexSessionId(dedupId:string):string {
 return dedupId.replace(/^codex:/,'').split(':')[0];
}
/**
 * Skeleton Crew writes a Codex session as one row per model and effort it ran, and the
 * native store counts the session as a whole, so the session's rows are matched together.
 * `reasoning` is null unless every row recorded it.
 */
export function meterUnits(rows:Meter[]):MeterUnit[] {
 const units=new Map<string,MeterUnit>();
 for(const r of rows){
  const key=r.vendor==='codex'?'codex:'+codexSessionId(r.dedup_id):r.vendor+'\u0000'+r.dedup_id;
  const u=units.get(key);
  if(!u){units.set(key,{...r,dedup_id:r.vendor==='codex'?key:r.dedup_id,reasoning:r.reasoning??null,requests:[r.dedup_id]});continue;}
  u.input+=r.input;u.output+=r.output;u.cache+=r.cache;u.write+=r.write;
  u.reasoning=u.reasoning==null||r.reasoning==null?null:u.reasoning+r.reasoning;u.requests.push(r.dedup_id);
 }
 return [...units.values()];
}
/**
 * Until 2026-11-29 the upstream Codex scanner stored output as raw output + reasoning, but
 * Codex's raw output already contains reasoning. Rows written since record `reasoning` beside
 * output and are never corrected; an older row is corrected only when its counters match the
 * native session exactly.
 */
export function normalizedMeter<T extends Meter>(native:Counters|undefined,meter:T):T {
 if(meter.vendor!=='codex'||meter.reasoning!=null)return meter;
 if(native&&(native.reasoning??0)>0&&meter.input===native.input&&meter.cache===native.cache&&meter.output===native.output+native.reasoning!)return {...meter,output:meter.output-native.reasoning!};
 return meter;
}
function main(){
 const data=withLegacyEventsDb(db=>{
  // Stores written before the meter recorded reasoning have no such column.
  const reasoning=(db.prepare('PRAGMA table_info(usage_messages)').all() as {name:string}[]).some(c=>c.name==='reasoning_tokens')?'reasoning_tokens':'NULL';
  return {rows:db.prepare(`SELECT dedup_id,vendor,work_item_id,cwd,input_tokens AS input,output_tokens AS output,cache_read_tokens AS cache,cache_creation_tokens AS write,${reasoning} AS reasoning FROM usage_messages`).all() as Meter[],tasks:new Set((db.prepare('SELECT work_item_id FROM work_item_status UNION SELECT work_item_id FROM work_item_summary').all() as {work_item_id:string}[]).map(r=>r.work_item_id))};
 });
 const pathTasks=new Map<string,string|null>();const meter=meterUnits(data.rows.flatMap(r=>{if(r.work_item_id)return [r];if(!r.cwd)return [];if(!pathTasks.has(r.cwd))pathTasks.set(r.cwd,taskFromPath(crewPathSuffix(r.cwd),data.tasks));const wi=pathTasks.get(r.cwd);return wi?[{...r,work_item_id:wi}]:[];}));
 const native=withStore(db=>{
  const messages=new Map((db.prepare("SELECT dedup_key,input_tokens AS input,output_tokens+COALESCE(reasoning_tokens,0) AS output,cache_read_tokens AS cache,cache_write_tokens AS write FROM usage_events WHERE dedup_key LIKE 'claude:%' OR source='litellm'").all() as (Counters&{dedup_key:string})[]).map(r=>[r.dedup_key,r]));
  const sessions=new Map((db.prepare("SELECT session_id,SUM(input_tokens) AS input,SUM(output_tokens+COALESCE(reasoning_tokens,0)) AS output,SUM(reasoning_tokens) AS reasoning,SUM(cache_read_tokens) AS cache,SUM(cache_write_tokens) AS write FROM usage_events WHERE agent='codex' GROUP BY session_id").all() as (Counters&{session_id:string})[]).map(r=>[r.session_id,r]));
  return {messages,sessions};
 });
 const tasks=new Map<string,{covered:boolean;input:number;output:number;legacyOutput:number;requests:string[]}>(),counterGaps:Record<string,number>={};let normalized=0;
 for(const r of meter){const t=tasks.get(r.work_item_id!)??{covered:true,input:0,output:0,legacyOutput:0,requests:[]};
  const n=r.vendor==='claude'?native.messages.get('claude:'+r.dedup_id):r.vendor==='codex'?native.sessions.get(codexSessionId(r.dedup_id)):r.vendor==='proxy'?native.messages.get(r.dedup_id.replace(/^proxy:/,'litellm:')):undefined;
  const nonzero=r.input+r.output+r.cache+r.write>0;
  if(nonzero){const corrected=normalizedMeter(n,r);if(corrected!==r)normalized++;const ok=covers(n,corrected);t.covered&&=ok;if(!ok){const key=r.vendor+':'+(n?'counters':'missing');counterGaps[key]=(counterGaps[key]??0)+1;}t.input+=r.input+r.cache+r.write;t.output+=corrected.output;t.legacyOutput+=r.output;t.requests.push(...r.requests);}
  tasks.set(r.work_item_id!,t);
 }
 const episodes=withStore(db=>db.prepare(`SELECT t.task_id,t.episode_id,t.attributes_json,COUNT(*) n,SUM(r.completed_event_id IS NULL) incomplete,COALESCE(SUM(r.input_tokens),0) input,COALESCE(SUM(r.output_tokens),0) output
  FROM agent_loop_tasks t JOIN agent_loop_runs r USING(task_id,episode_id) WHERE t.producer_name='skeleton-crew' GROUP BY t.task_id,t.episode_id`).all() as {task_id:string;episode_id:string;attributes_json:string;n:number;incomplete:number;input:number;output:number}[]);
 const evidence=[],excluded={no_meter:0,uncovered:0,export_exceeds_native:0};
 for(const e of episodes){const a=JSON.parse(e.attributes_json),wi=typeof a.work_item_id==='string'?a.work_item_id:e.task_id,t=tasks.get(wi);
  if(!t?.requests.length){excluded.no_meter++;continue;}if(!t.covered){excluded.uncovered++;continue;}if(e.input>t.input||e.output>t.legacyOutput){excluded.export_exceeds_native++;continue;}
  const proof={task_id:e.task_id,episode_id:e.episode_id,run_count:e.n,native_input_tokens:t.input,native_output_tokens:t.output,covered_export_output_tokens:t.legacyOutput,proof_hash:hash({work_item_id:wi,requests:t.requests.sort(),input:t.input,output:t.output,legacy_output:t.legacyOutput})};
  if(!process.argv.includes('--dry-run'))preferNativeCosts(proof);evidence.push({...proof,work_item_id:wi,native_requests:t.requests.length});
 }
 const dir=path.join(os.homedir(),'.blackbox/backfills');fs.mkdirSync(dir,{recursive:true,mode:0o700});
 if(!process.argv.includes('--dry-run'))fs.writeFileSync(path.join(dir,'crew-cost-mirror-audit.json'),JSON.stringify({created_at:new Date().toISOString(),method:'Skeleton Crew collector/projection derives run deltas from CostSync native snapshots; all retained meter requests verified against canonical counters. Codex meter rows matched per session across their per-model rows; legacy reasoning duplication normalized only when the counters match exactly and the rows predate the recorded reasoning column. Export totals covered; partial mirrors do not supersede native requests.',source_files:['apps/crew_core/lib/crew/agent_loop/projection.ex','apps/crew_core/lib/crew/cost_sync.ex','apps/crew_core/lib/crew/usage_meter/codex_scanner.ex'],evidence},null,2),{mode:0o600});
 console.log(JSON.stringify({complete:true,episodes:episodes.length,verified_native_mirrors:evidence.length,unresolved:episodes.length-evidence.length,normalized_codex_records:normalized,excluded,counter_gaps:counterGaps}));
}
if(process.argv[1]?.endsWith('reconcile-crew-cost-mirrors.ts'))main();
