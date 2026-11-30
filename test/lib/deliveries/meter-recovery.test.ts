import {describe,it,expect} from 'vitest';import path from 'node:path';
import {meterEvent,recoverMessages,type MeterMessage} from '../../../scripts/recover-crew-usage-history';
import {codexSessionId,covers,meterUnits,normalizedMeter} from '../../../scripts/reconcile-crew-cost-mirrors';
import {withStore,insertUsageEvents} from '@/lib/store';import {tmpDir} from '../../helpers/tmp';
const record:MeterMessage={dedup_id:'msg_one:req_one',ts:1780000000,cwd:'/workspace/app',work_item_id:'task-auto',repo_id:'app',model:'claude-example',input_tokens:10,output_tokens:4,cache_read_tokens:20,cache_creation_tokens:8};
describe('retained native billing recovery',()=>{
 it('normalizes the proven Codex reasoning duplication only with exact matching counters',()=>{
  const native={input:10,cache:20,write:0,output:8,reasoning:3};
  // A row from a store that predates the reasoning column.
  const meter={...native,output:11,reasoning:null,dedup_id:'codex:session',vendor:'codex',work_item_id:'task',cwd:null};
  expect(normalizedMeter(native,meter).output).toBe(8);
  expect(normalizedMeter({...native,input:9},meter)).toBe(meter);
  expect(normalizedMeter(native,{...meter,vendor:'claude'}).output).toBe(11);
 });
 it('reads the session out of a per-model Codex row id',()=>{
  expect(codexSessionId('codex:01a1fa65-b572')).toBe('01a1fa65-b572');
  expect(codexSessionId('codex:01a1fa65-b572:gpt-6-luna:max')).toBe('01a1fa65-b572');
 });
 it('folds a Codex session written as one row per model into one record before matching it',()=>{
  const row=(dedup_id:string,input:number,output:number,reasoning:number|null)=>({dedup_id,vendor:'codex',work_item_id:'task',cwd:null,input,output,cache:10,write:0,reasoning});
  const units=meterUnits([row('codex:s1',4,7,null),row('codex:s1:gpt-6-luna:max',6,9,null),{...row('msg:req',1,1,null),vendor:'claude'}]);
  expect(units).toHaveLength(2);
  const [session]=units;
  expect(session).toMatchObject({dedup_id:'codex:s1',input:10,output:16,cache:20,reasoning:null,requests:['codex:s1','codex:s1:gpt-6-luna:max']});
  // Native output counts reasoning once; the legacy meter rows counted it twice.
  const native={input:10,cache:20,write:0,output:13,reasoning:3};
  expect(normalizedMeter(native,session).output).toBe(13);
  expect(covers(native,normalizedMeter(native,session))).toBe(true);
 });
 it('leaves a Codex row alone once the meter records reasoning beside output',()=>{
  const native={input:10,cache:20,write:0,output:8,reasoning:3};
  // Counters that look exactly like the double count, but the row says reasoning is a breakdown.
  const fixed={...native,output:11,reasoning:3,dedup_id:'codex:session',vendor:'codex',work_item_id:'task',cwd:null};
  expect(normalizedMeter(native,fixed)).toBe(fixed);
  const exact={...fixed,output:8};
  expect(normalizedMeter(native,exact)).toBe(exact);
  const [unit]=meterUnits([exact,{...exact,dedup_id:'codex:session:gpt-6-luna:max',input:0,cache:0,output:0,reasoning:0}]);
  expect(unit.reasoning).toBe(3);expect(normalizedMeter(native,unit)).toBe(unit);
 });
 it('requires every native counter to cover a mirrored record',()=>{
  const meter={input:1,output:2,cache:3,write:4};expect(covers(meter,meter)).toBe(true);expect(covers({...meter,cache:2},meter)).toBe(false);expect(covers(undefined,meter)).toBe(false);
 });
 it('retains the original billing identity and counters without inventing paid cost or session metadata',()=>{
  expect(meterEvent(record)).toMatchObject({dedup_key:'claude:msg_one:req_one',input_tokens:10,output_tokens:4,cache_read_tokens:20,cache_write_tokens:8,cost_usd_reported:null,session_id:null,work_ref:'task-auto'});
  expect(meterEvent({...record,input_tokens:-1})).toBeNull();expect(meterEvent({...record,dedup_id:'synthetic'})).toBeNull();
 });
 it('inserts missing requests once while preserving richer existing transcript facts',()=>{
  const temp=tmpDir('meter-recovery'),store=path.join(temp.dir,'store.db');
  try{withStore(db=>insertUsageEvents(db,[{...meterEvent(record)!,session_id:'original-session',requested_effort:'high'}]),store);
   const fresh={...record,dedup_id:'msg_two:req_two'};
   expect(recoverMessages([{...record,input_tokens:999},fresh,fresh],store)).toEqual({inserted:1,existing:2,invalid:0});
   expect(recoverMessages([record,fresh],store).inserted).toBe(0);
   const rows=withStore(db=>db.prepare('SELECT session_id,requested_effort,input_tokens FROM usage_events ORDER BY id').all(),store);
   expect(rows).toEqual([{session_id:'original-session',requested_effort:'high',input_tokens:10},{session_id:null,requested_effort:null,input_tokens:10}]);
  }finally{temp.cleanup();}
 });
});
