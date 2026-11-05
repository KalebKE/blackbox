import { argValue,hasFlag } from '../args';
import { backfillStatus, importBackfill, runBackfill, resumeBackfill } from '../../lib/deliveries/backfill';
import {readEfficiency} from '../../lib/deliveries/efficiency';
export async function run(argv:string[]):Promise<number>{
 const command=argv[0]??'status',runId=argValue(argv,'--run-id')??undefined;
 if(command==='status'){console.log(JSON.stringify(backfillStatus(runId),null,2));return 0;}
 if(command==='import'){const directory=argValue(argv,'--dir');if(!directory)throw new Error('--dir is required');const budget=Number(argValue(argv,'--budget')??30);if(!Number.isFinite(budget)||budget<=0)throw new Error('budget must be positive');console.log(JSON.stringify(importBackfill(directory,{runId,budget,reconcileAllWorkRefs:hasFlag(argv,'--reconcile-all-work-refs'),includeFailed:hasFlag(argv,'--include-failed')})));return 0;}
 if(command==='resume'){if(!runId)throw new Error('--run-id is required');console.log(JSON.stringify(resumeBackfill(runId,argValue(argv,'--budget')?Number(argValue(argv,'--budget')):undefined,undefined,hasFlag(argv,'--retry-transient')),null,2));return 0;}
 if(command==='worker'){
  if(!runId)throw new Error('--run-id is required');let stop=false;process.on('SIGINT',()=>{stop=true;});process.on('SIGTERM',()=>{stop=true;});
  const priorityGroupIds=hasFlag(argv,'--priority-linked')?(readEfficiency()?.facts.filter(f=>f.models.length&&f.points===null).map(f=>f.id)??[]):undefined;
  const result=await runBackfill(runId,{priorityGroupIds,concurrency:Number(argValue(argv,'--workers')??8),maxJobs:argValue(argv,'--limit')?Number(argValue(argv,'--limit')):undefined,shouldStop:()=>stop,onProgress:n=>{if(n%10===0)console.log(JSON.stringify(backfillStatus(runId)));}});
  console.log(JSON.stringify(result,null,2));return 0;
 }
 throw new Error('usage: blackbox history status|import --dir DIR --budget USD|worker --run-id ID [--workers N] [--priority-linked] [--limit N]|resume --run-id ID [--budget USD] [--retry-transient]');
}
