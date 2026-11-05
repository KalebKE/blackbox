import fs from 'node:fs';
import crypto from 'node:crypto';
import { z } from 'zod';
import {assessorExecution,type DeliveryConfig} from './config';
import { calibrationPrompt, calibrationSchema, HOUSE_GUIDE } from './calibration';
import { providerCompletion, providerRequest } from './providers';
import type { Fetcher } from './github';
import type { Assessment, PullRequestSnapshot } from './types';
export type GuideBundle = Record<string,{text:string;sha256:string;source:string}>;
const digest=(s:string)=>crypto.createHash('sha256').update(s).digest('hex');
export function readGuideBundle(file?:string):GuideBundle {
 if(!file)return {};
 const parsed=z.record(z.string(),z.object({text:z.string(),sha256:z.string(),source:z.string()})).parse(JSON.parse(fs.readFileSync(file,'utf8')));
 for(const g of Object.values(parsed))if(digest(g.text)!==g.sha256)throw new Error('guide bundle fingerprint mismatch');
 return parsed;
}
export function fixedRubricHash():string { return digest(calibrationPrompt('project-guide','<versioned repository guide>')); }
export function guideBundleHash(file?:string):string {return digest(JSON.stringify(readGuideBundle(file)));}
export function stripDeclaredEstimates(body:string):string {
 return body.replace(/^#{1,6}\s+(?:estimated time|story points|estimate)\b[^\n]*\n[\s\S]*?(?=^#{1,6}\s|(?![\s\S]))/gim,'')
   .replace(/^\s*\*\*(?:estimate|story points|points)\s*:?\*\*[^\n]*$/gim,'')
   .replace(/\*\*\d+(?:\.\d+)?\s*SP\*\*/gi,'[declared estimate withheld]');
}
export function containsCredential(text:string):boolean {
 return /\b(?:github_pat_[\w]{30,}|gh[pousr]_[\w]{30,}|sk-(?:proj-|or-v1-|ant-)?[\w-]{24,})|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(text) || /\bAKIA[A-Z0-9]{16}\b|(?:api[_-]?key|secret_access_key|client_secret|password)["']?\s*[:=]\s*["'][A-Za-z0-9_+\/=-]{32,}["']/i.test(text);
}
/** Enforce the existing schema: unmeasured verification is uncertainty, not missing source/spec. */
export function sizingUncertainties(a:z.infer<typeof calibrationSchema>){
 const moved=a.missing_information.filter(text=>
  !/\b(?:requirements?|specifications?|acceptance criteria|source|code|implementation|definitions?|expected behavior|intended behavior|api contract|architecture|design decisions)\b/i.test(text)&&
  /\b(?:tests? (?:results?|execution|outcomes?)|testing|verification|validation|benchmarks?|measurements?|ci (?:results?|logs|status)|build (?:results?|success)|performance (?:impact|results?|analysis)|battery (?:impact|usage)|memory (?:usage|profile)|accessibility (?:audit|test)|analytics|rollout (?:results?|metrics)|regression (?:test|coverage))\b/i.test(text));
 const uncertainties=[...new Set([...(a.uncertainties??[]),...moved])];
 if(!moved.length||uncertainties.length>20)return {assessment:a,moved:[] as string[]};
 return {assessment:calibrationSchema.parse({...a,missing_information:a.missing_information.filter(s=>!moved.includes(s)),uncertainties}),moved};
}
export function fixedEvidence(members:PullRequestSnapshot[],cfg:DeliveryConfig){
 const guides=readGuideBundle(cfg.assessor.guide_bundle);
 const guideText=[...new Set(members.map(p=>p.repo))].sort().map(repo=>`Repository ${repo}:\n${guides[repo]?.text??HOUSE_GUIDE}`).join('\n\n');
 const messages=[{role:'system',content:calibrationPrompt('project-guide',guideText)},{role:'user',content:JSON.stringify(members.map(p=>({repo:p.repo,number:p.number,title:p.title,body:stripDeclaredEstimates(p.body),base_sha:p.base_sha,head_sha:p.head_sha,delivered_sha:p.merge_sha,files:p.files,supporting_source_not_additional_changes:p.supporting_files,linked_issues:p.linked_issues.map(i=>({...i,body:stripDeclaredEstimates(i.body)}))})))}];
 return {guides,guideText,messages};
}
export async function assessFixed(members:PullRequestSnapshot[],cfg:DeliveryConfig,fetcher:Fetcher){
 const a=assessorExecution(cfg.assessor);let assessment:Assessment|null=null,error:string|null=null,cost:number|null=0;
 const usage:Record<string,unknown>={rubric:'project-guide-v1',provider:a.provider,requested_model:a.model,profile_provider:cfg.assessor.provider,profile_model:cfg.assessor.model,provider_only:a.provider_only,requests:0,valuation:'estimated_api',retrospective:true};
 try{
  if(members.some(p=>p.context_complete===false))throw new Error('Delivered PR context is incomplete');
  const {guides,guideText,messages}=fixedEvidence(members,cfg);
  usage.guide_bundle=guideBundleHash(a.guide_bundle);usage.guides=members.map(p=>({repo:p.repo,source:guides[p.repo]?.source??'shared-guide fallback',sha256:guides[p.repo]?.sha256??digest(HOUSE_GUIDE)}));
  if(JSON.stringify(messages).length>a.max_context_chars)throw new Error('Complete delivered patch and guide exceed the context budget');
  const rawEvidence=[guideText,...members.flatMap(p=>[p.repo,p.title,p.body,...p.files.flatMap(f=>[f.filename,f.patch??'']),...(p.supporting_files??[]).flatMap(f=>[f.path,f.content]),...p.linked_issues.flatMap(i=>[i.title,i.body])])].join('\n');
  if(containsCredential(rawEvidence))throw new Error('Potential credential material in historical evidence; manual review required');
  const request=providerRequest(a,messages,[]);const body=request.body as Record<string,unknown>;delete body.tools;
  if(a.provider!=='anthropic'){body.temperature=a.temperature??.2;body.reasoning_effort=a.reasoning_effort??'none';body.response_format={type:'json_schema',json_schema:{name:'complexity_assessment',strict:true,schema:z.toJSONSchema(calibrationSchema,{unrepresentable:'any'})}};}
  usage.requests=1;cost=null;
  const res=await fetcher(a.url!,{method:'POST',headers:request.headers,body:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(a.timeout_seconds*1000)});
  if(!res.ok){if([400,401,402,403,404,429].includes(res.status))cost=0;throw new Error(`assessor HTTP ${res.status}`);}
  const raw=await res.json() as {model?:string;provider?:string;usage?:{estimated_cost?:number;cost?:number}};
  const reply=providerCompletion(a,raw);usage.resolved_model=raw.model;usage.resolved_provider=raw.provider;usage.tokens=reply.usage;
  const reported=a.provider==='deepinfra'?raw.usage?.estimated_cost:a.provider==='openrouter'?raw.usage?.cost:undefined;
  if(typeof reported==='number'&&Number.isFinite(reported)&&reported>=0){cost=reported;usage.valuation=a.provider==='deepinfra'?'provider_estimated_api':'provider_reported_usd';}
  else if(typeof reply.usage?.prompt_tokens==='number'&&typeof reply.usage?.completion_tokens==='number'&&a.input_per_million!==undefined&&a.output_per_million!==undefined)cost=(reply.usage.prompt_tokens*a.input_per_million+reply.usage.completion_tokens*a.output_per_million)/1e6;
  if(a.provider==='openrouter'&&a.provider_only?.length&&(typeof raw.provider!=='string'||!a.provider_only.some(p=>p.toLowerCase()===raw.provider!.toLowerCase())))throw new Error('Assessor response backend differs from the pinned route');
  const parsed=calibrationSchema.parse(JSON.parse(reply.choices?.[0]?.message?.content??''));
  const normalized=sizingUncertainties(parsed);assessment=normalized.assessment;
  if(normalized.moved.length)usage.rubric_adjudication={rule:'verification-uncertainty-v1',raw_missing_information:parsed.missing_information,moved_to_uncertainties:normalized.moved};
  if(assessment.missing_information.length)error='Assessor reported blocking context gaps';
 }catch(e){if(e instanceof Error&&e.name==='BackfillBudgetError'){cost=0;usage.requests=0;}error=e instanceof SyntaxError?'invalid assessor JSON':e instanceof Error&&e.name==='ZodError'?'invalid assessment schema':e instanceof Error?e.message.slice(0,300):'assessment failed';}
 return {assessment,error,cost,usage};
}
