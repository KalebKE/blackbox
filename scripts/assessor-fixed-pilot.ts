/** Fixed-evidence control: measures sizing separately from autonomous retrieval. */
import fs from 'node:fs';
import path from 'node:path';
import { deliveryConfigSchema, ASSESSOR_PROVIDERS } from '../src/lib/deliveries/config';
import { assessmentSchema, type PullRequestSnapshot } from '../src/lib/deliveries/types';
import { ASSESSOR_SYSTEM_PROMPT, assessmentHash } from '../src/lib/deliveries/assessor';
import { providerRequest, providerCompletion } from '../src/lib/deliveries/providers';
async function main() {
 const root = process.argv[2]; if (!root) throw new Error('provide experiment directory');
 const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
 const fallback = JSON.parse(fs.readFileSync(path.join(root, 'deepseek-fallback-manifest.json'), 'utf8'));
 const models = [...manifest.models, ...fallback.models].filter(m => m.provider === 'deepinfra');
 const inputs: PullRequestSnapshot[] = JSON.parse(fs.readFileSync(path.join(root, 'inputs.json'), 'utf8'));
 const out = path.join(root, 'fixed-evidence'); fs.mkdirSync(out, { recursive: true });
 const schema = { type: 'object', required: ['expert_hours','task_type','scope','reasoning','localization','constraints','rationale','evidence','missing_information'], properties: {
  expert_hours: { type: 'object', required: ['low','central','high'], properties: { low: { type: 'number', exclusiveMinimum: 0 }, central: { type: 'number', exclusiveMinimum: 0 }, high: { type: 'number', exclusiveMinimum: 0 } } },
  task_type: { enum: ['bugfix','feature','refactor','tests','migration','maintenance','mixed'] }, scope: { enum: ['single-behavior','component','multiple-components','multiple-systems'] }, reasoning: { enum: ['mechanical','established-pattern','substantial-reasoning','unresolved-design'] }, localization: { enum: ['explicit','localized','exploratory','unknown'] }, constraints: { type: 'array',items:{type:'string'} }, rationale:{type:'string'},evidence:{type:'array',items:{type:'string'}}, missing_information:{type:'array',items:{type:'string'}} } };
 const system = ASSESSOR_SYSTEM_PROMPT.slice(0, ASSESSOR_SYSTEM_PROMPT.indexOf('Use read-only tools')) + '\nThis controlled trial supplies the same complete PR patches and linked issues to every assessor. No browsing tools are available. Assess only the supplied evidence; flag missing context. Return one JSON object satisfying this schema. Choose your own hour estimates, with low <= central <= high.\n' + JSON.stringify(schema);
 fs.writeFileSync(path.join(out,'protocol.json'),JSON.stringify({rubric:'expert-hours-fixed-evidence-v1',system,models,trials:3,max_output_tokens:4096,timeout_seconds:90,budget_usd:1,scope_definition:'single-behavior = one narrow change; component = one subsystem plus tests; multiple-components = coordinated production components; multiple-systems = independently deployed systems',limitations:'Complete available PR patches, not complete repository context. No measured human baseline. Provider default sampling.'},null,2));
 const resultFile=path.join(out,'results.jsonl');
 const prior=fs.existsSync(resultFile)?fs.readFileSync(resultFile,'utf8').trim().split('\n').filter(Boolean).map(s=>JSON.parse(s)):[];
 let spent=prior.reduce((s,r)=>s+r.estimated_api_usd,0),reserved=0,cursor=0;
 const jobs=Array.from({length:3},(_,trial)=>inputs.flatMap(p=>models.map(m=>({p,m,trial:trial+1})))).flat();
 async function worker() { while(cursor<jobs.length) {
  const {p,m,trial}=jobs[cursor++]; if(prior.some(r=>r.pr===p.number&&r.model===m.model&&r.trial===trial)) continue;
  const cfg=deliveryConfigSchema.parse({assessor:{...m,key:process.env[ASSESSOR_PROVIDERS[m.provider as 'deepinfra'].key_env],max_output_tokens:4096}}).assessor;
  const packet={repo:p.repo,number:p.number,title:p.title,body:p.body,base_sha:p.base_sha,head_sha:p.head_sha,linked_issues:p.linked_issues,files:p.files};
  const req=providerRequest(cfg,[{role:'system',content:system},{role:'user',content:JSON.stringify(packet)}],[]);
  const body={...req.body as object,response_format:{type:'json_object'}};
  delete (body as Record<string,unknown>).tools;
  const bound=(Buffer.byteLength(JSON.stringify(body))*m.input_per_million+4096*m.output_per_million)/1e6;
  if(spent+reserved+bound>1) throw new Error('fixed-evidence budget exhausted'); reserved+=bound;
  const start=Date.now(); let raw:unknown=null,status=0,error:string|null=null,result:unknown=null,cost=bound,usageKnown=false;
  try {
   const res=await fetch(ASSESSOR_PROVIDERS.deepinfra.url,{method:'POST',headers:req.headers,body:JSON.stringify(body),signal:AbortSignal.timeout(90000)});status=res.status;raw=await res.json();
   const completion=providerCompletion(cfg,raw),u=completion.usage;
   if(typeof u?.prompt_tokens==='number'&&typeof u?.completion_tokens==='number') {cost=(u.prompt_tokens*m.input_per_million+u.completion_tokens*m.output_per_million)/1e6;usageKnown=true;}
   if(!res.ok) throw new Error(`HTTP ${res.status}`);
   result=assessmentSchema.parse(JSON.parse(completion.choices?.[0]?.message?.content??''));
   if((result as {missing_information:string[]}).missing_information.length) error='missing context reported';
  }catch(e){error=e instanceof SyntaxError?'invalid JSON':e instanceof Error&&e.name==='ZodError'?'invalid schema':e instanceof Error?e.message:'failed';}
  reserved-=bound;spent+=cost;
  const r={pr:p.number,model:m.model,provider:m.provider,trial,input_hash:assessmentHash([p]),assessment:result,status:error?'incomplete':'complete',error,estimated_api_usd:cost,usage_known:usageKnown,elapsed_seconds:(Date.now()-start)/1000};
  fs.appendFileSync(resultFile,JSON.stringify(r)+'\n');fs.writeFileSync(path.join(out,`${p.number}-${m.model.replace(/[^\w.-]/g,'_')}-${trial}.json`),JSON.stringify({response:raw,http_status:status},null,2));console.log(JSON.stringify({...r,assessment:undefined,hours:(result as {expert_hours?:{central:number}})?.expert_hours?.central}));
 }}
 await Promise.all(Array.from({length:6},()=>worker()));
}
main().catch(e=>{console.error(e instanceof Error?e.message:'failed');process.exitCode=1;});
