/** Offline-ledger, resumable live calibration sweep. Credentials never enter artifacts. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { z } from 'zod';
import { calibrationSchema, calibrationPrompt } from './lib/calibration';
import { assessmentHash } from '../src/lib/deliveries/assessor';
import type { PullRequestSnapshot } from '../src/lib/deliveries/types';
const modelSchema = z.object({ model:z.string(), input_per_million:z.number().nonnegative(), output_per_million:z.number().nonnegative() });
const manifestSchema = z.object({ input_file:z.string(), guide_text:z.string().optional(), models:z.array(modelSchema).min(1), variants:z.array(z.enum(['unanchored','house-guide','decomposed','project-guide'])).min(1), trials:z.number().int().min(1).max(10), budget_usd:z.number().positive(), concurrency:z.number().int().min(1).max(12).default(8), max_tokens:z.number().int().positive().default(4096), timeout_seconds:z.number().positive().default(90), reasoning_effort:z.enum(['none','low','medium','high']).optional(), response_mode:z.enum(['json_object','json_schema']).default('json_object'), temperature:z.number().min(0).max(2).optional() });
async function main() {
 const file=path.resolve(process.argv[2]??'');const out=path.resolve(process.argv[3]??'');
 if(!process.argv[2]||!process.argv[3]) throw new Error('usage: tsx scripts/calibration-sweep.ts MANIFEST OUT');
 const manifest=manifestSchema.parse(JSON.parse(fs.readFileSync(file,'utf8')));
 const inputs:PullRequestSnapshot[]=JSON.parse(fs.readFileSync(manifest.input_file,'utf8'));
 const key=process.env.DEEPINFRA_API_KEY??process.env.DEEPINFRA_TOKEN;if(!key) throw new Error('missing DeepInfra key');
 const prompts=Object.fromEntries(manifest.variants.map(v=>[v,calibrationPrompt(v,manifest.guide_text)]));
 const protocol={manifest,prompts,input_sha256:crypto.createHash('sha256').update(fs.readFileSync(manifest.input_file)).digest('hex'),sampling:{temperature:manifest.temperature??'provider default',reasoning_effort:manifest.reasoning_effort??'provider default',seed:'unset'},endpoint:'https://api.deepinfra.com/v1/openai/chat/completions'};
 fs.mkdirSync(out,{recursive:true,mode:0o700});
 const protocolPath=path.join(out,'protocol.json');
 if(fs.existsSync(protocolPath)&&fs.readFileSync(protocolPath,'utf8')!==JSON.stringify(protocol,null,2)) throw new Error('protocol changed: use a new output directory');
 fs.writeFileSync(protocolPath,JSON.stringify(protocol,null,2));
 const resultsFile=path.join(out,'results.jsonl');
 const prior:Record<string,unknown>[]=fs.existsSync(resultsFile)?fs.readFileSync(resultsFile,'utf8').trim().split('\n').filter(Boolean).map(s=>JSON.parse(s)):[];
 let spent=prior.reduce((s,r)=>s+Number(r.budget_cost_usd),0),reserved=0,cursor=0;
 const jobs=Array.from({length:manifest.trials},(_,trial)=>inputs.flatMap(p=>manifest.variants.flatMap(variant=>manifest.models.map(model=>({p,variant,...model,trial:trial+1}))))).flat();
 const disabled=new Set<string>();let stop=false;process.on('SIGINT',()=>{stop=true;});process.on('SIGTERM',()=>{stop=true;});
 async function worker(){while(cursor<jobs.length&&!stop){
  const j=jobs[cursor++];const identity=JSON.stringify([j.p.repo,j.p.number,j.p.head_sha,j.model,j.variant,j.trial]);
  if(prior.some(r=>r.identity===identity)) continue;
  const packet={repo:j.p.repo,number:j.p.number,title:j.p.title,body:j.p.body,base_sha:j.p.base_sha,head_sha:j.p.head_sha,linked_issues:j.p.linked_issues,files:j.p.files};
  const body={model:j.model,messages:[{role:'system',content:prompts[j.variant]},{role:'user',content:JSON.stringify(packet)}],max_tokens:manifest.max_tokens,response_format:manifest.response_mode==='json_schema'?{type:'json_schema',json_schema:{name:'complexity_assessment',strict:true,schema:z.toJSONSchema(calibrationSchema,{unrepresentable:'any'})}}:{type:'json_object'}, ...(manifest.reasoning_effort?{reasoning_effort:manifest.reasoning_effort}:{}), ...(manifest.temperature!==undefined?{temperature:manifest.temperature}:{})};
  const bound=(Buffer.byteLength(JSON.stringify(body))*j.input_per_million+manifest.max_tokens*j.output_per_million)/1e6;
  if(spent+reserved+bound>manifest.budget_usd){stop=true;console.log('estimated budget limit reached');break;}
  reserved+=bound;const start=Date.now();let raw:unknown=null,httpStatus=0,error:string|null=null,assessment:unknown=null,knownCost:number|null=null,budgetCost=bound;
  try{
   if(disabled.has(j.model)){budgetCost=0;throw new Error('provider/model disabled after nonretryable error');}
   const res=await fetch(protocol.endpoint,{method:'POST',headers:{Authorization:`Bearer ${key}`,'content-type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(manifest.timeout_seconds*1000)});httpStatus=res.status;raw=await res.json();
   const data=raw as {usage?:{prompt_tokens?:number;completion_tokens?:number};choices?:{finish_reason?:string;message?:{content?:string}}[]};
   if(typeof data.usage?.prompt_tokens==='number'&&typeof data.usage?.completion_tokens==='number'){knownCost=(data.usage.prompt_tokens*j.input_per_million+data.usage.completion_tokens*j.output_per_million)/1e6;budgetCost=knownCost;}
   if(!res.ok){if([400,401,403,404].includes(res.status)){disabled.add(j.model);budgetCost=0;}throw new Error(`HTTP ${res.status}`);}
   if(data.choices?.[0]?.finish_reason==='length') throw new Error('output token budget exhausted');
   assessment=calibrationSchema.parse(JSON.parse(data.choices?.[0]?.message?.content??''));
  }catch(e){error=e instanceof SyntaxError?'invalid JSON':e instanceof Error&&e.name==='ZodError'?'invalid schema':e instanceof Error?e.message:'request failed';}
  reserved-=bound;spent+=budgetCost;
  const row={identity,repo:j.p.repo,pr:j.p.number,input_hash:assessmentHash([j.p]),model:j.model,variant:j.variant,trial:j.trial,assessment,error,http_status:httpStatus,known_api_estimate_usd:knownCost,budget_cost_usd:budgetCost,elapsed_seconds:(Date.now()-start)/1000};
  fs.appendFileSync(resultsFile,JSON.stringify(row)+'\n');fs.writeFileSync(path.join(out,crypto.createHash('sha256').update(identity).digest('hex')+'.json'),JSON.stringify(raw,null,2));
  console.log(JSON.stringify({pr:j.p.number,model:j.model,variant:j.variant,trial:j.trial,error,points:(assessment as {complexity_points?:number})?.complexity_points,spent:+spent.toFixed(4)}));
 }}
 await Promise.all(Array.from({length:manifest.concurrency},()=>worker()));console.log(JSON.stringify({finished:!stop,scheduled:jobs.length,estimated_budget_used:spent,out}));
}
main().catch(e=>{console.error(e instanceof Error?e.message:'sweep failed');process.exitCode=1;});
