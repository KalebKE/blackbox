/** Restore complete pinned diffs, omitting only mechanical indexes/locks and encoded binary payloads. */
import fs from 'node:fs';import path from 'node:path';import os from 'node:os';import crypto from 'node:crypto';import {execFileSync} from 'node:child_process';
import {withStore} from '../src/lib/store';import {deliveryConfig} from '../src/lib/deliveries/config';import {fixedEvidence} from '../src/lib/deliveries/fixed-assessor';
import {githubRepo} from './link-codex-pr-history';import type {PullRequestSnapshot} from '../src/lib/deliveries/types';
const digest=(s:string)=>crypto.createHash('sha256').update(s).digest('hex');
export function compactEvidence(filename:string,patch:string):string {
 const mechanical=/(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json|yarn\.lock|Cargo\.lock|Gemfile\.lock|Podfile\.lock|Package\.resolved|poetry\.lock|uv\.lock|go\.sum)$|(?:^|\/)archunit_store\//.test(filename)||/(?:^|\/)\.skyhook\/(?:graph\.json|map\.json|map\.md)$/.test(filename);
 if(mechanical)return `[Mechanically generated lock/index content omitted; sha256=${digest(patch)}. Path and change counts retained.]`;
 return patch.replace(/data:((?:image|font|audio|video)\/[\w.+-]+|application\/(?:font-[\w-]+|octet-stream));base64,([A-Za-z0-9+/=]{256,})/g,(_match,type:string,data:string)=>`data:${type};base64,[binary payload omitted; bytes=${Buffer.from(data,'base64').length}; sha256=${digest(data)}]`);
}
export function parsePinnedDiff(numstat:string,patch:string,prior:PullRequestSnapshot['files']):PullRequestSnapshot['files'] {
 const parts=numstat.split('\0'),files:PullRequestSnapshot['files']=[];
 for(let i=0;i<parts.length;i++){if(!parts[i])continue;const [a,d,...rest]=parts[i].split('\t');let filename=rest.join('\t');if(!filename){i++;filename=parts[++i];}if(!filename)throw new Error('Incomplete diff path');
  files.push({filename,status:a==='-'?'binary':prior.find(f=>f.filename===filename)?.status??'modified',additions:Number(a)||0,deletions:Number(d)||0});
 }
 const blocks=patch.split(/^diff --git /m).slice(1);if(files.length!==blocks.length)throw new Error('Diff metadata does not match patch blocks');
 return files.map((f,i)=>({...f,patch:compactEvidence(f.filename,'diff --git '+blocks[i])}));
}
export function changedLines(patch:string):string[] {return patch.split('\n').filter(line=>(line.startsWith('+')&&!line.startsWith('+++ '))||(line.startsWith('-')&&!line.startsWith('--- ')));}
async function main(){
 const runId=process.argv[2];if(!runId)throw new Error('Provide the existing historical run ID');
 const cfg=deliveryConfig(),dir=path.join(os.homedir(),'.blackbox/backfills/repaired-pr-history-context');fs.mkdirSync(path.join(dir,'snapshots'),{recursive:true,mode:0o700});
 const inventory=JSON.parse(fs.readFileSync(path.join(os.homedir(),'.blackbox/backfills/pr-repository-inventory.json'),'utf8')) as {root:string;origin:string}[];
 const roots=new Map(inventory.flatMap(r=>{const repo=githubRepo(r.origin);return repo?[[repo,r.root] as const]:[];}));
 const candidates=withStore(db=>db.prepare("SELECT j.group_id,d.snapshot_json FROM delivery_backfill_jobs j JOIN deliveries d ON d.id=j.group_id WHERE j.run_id=? AND (j.state='unavailable' OR (j.state='incomplete' AND j.error LIKE '%context budget%'))").all(runId) as {group_id:string;snapshot_json:string}[]);
 const evidence=[];let recovered=0,tooLarge=0,unavailable=0;
 for(const row of candidates){const p=JSON.parse(row.snapshot_json) as PullRequestSnapshot,root=roots.get(p.repo.toLowerCase());if(!root){unavailable++;continue;}
  const git=(args:string[])=>execFileSync('git',['-C',root,...args],{encoding:'utf8',stdio:['ignore','pipe','ignore'],maxBuffer:64*1024*1024,timeout:30000}).trimEnd();
  try{
   const head=p.merged_at?p.merge_sha:p.head_sha;if(!head)throw new Error('No pinned head');
   try{git(['cat-file','-e',head+'^{commit}']);}catch{
    // Fetch a read-only PR ref without changing branches, worktrees or FETCH_HEAD.
    execFileSync('git',['-C',root,'fetch','--quiet','--no-write-fetch-head','origin',`refs/pull/${p.number}/head`],{stdio:'ignore',timeout:30000,env:{...process.env,GIT_TERMINAL_PROMPT:'0'}});
    git(['cat-file','-e',head+'^{commit}']);
   }
   const base=p.merged_at?git(['rev-parse',head+'^1']):git(['merge-base',p.base_sha,head]);
   const numstat=git(['diff','--find-renames','--numstat','-z',base,head]),patch=git(['diff','--find-renames','--no-ext-diff','--no-textconv','--patch',base,head]);
   let files=parsePinnedDiff(numstat,patch,p.files),snapshot:PullRequestSnapshot={...p,base_sha:base,files,context_complete:true,sync_errors:[],synced_at:new Date().toISOString()};
   let chars=JSON.stringify(fixedEvidence([snapshot],cfg).messages).length,zeroContext=false;
   if(chars>cfg.assessor.max_context_chars){
    const compact=git(['diff','--find-renames','--no-ext-diff','--no-textconv','--unified=0','--patch',base,head]);
    if(JSON.stringify(changedLines(patch))!==JSON.stringify(changedLines(compact)))throw new Error('Changed-line correspondence failed');
    files=parsePinnedDiff(numstat,compact,p.files).map(f=>({...f,patch:f.patch?.startsWith('diff --git ')?'[Unchanged context omitted; every added/deleted line and hunk/function header retained.]\n'+f.patch:f.patch}));
    snapshot={...snapshot,files};chars=JSON.stringify(fixedEvidence([snapshot],cfg).messages).length;zeroContext=true;
   }
   if(chars>cfg.assessor.max_context_chars){tooLarge++;evidence.push({id:p.id,status:'still-too-large',context_chars:chars});continue;}
   // Context recovery does not create trusted CI or clean-review evidence.
   fs.writeFileSync(path.join(dir,'snapshots',p.id.replaceAll(':','-')+'.json'),JSON.stringify({snapshot,work_refs:[],provenance:'Pinned local delivered/base-to-head diff; mechanical index/lock and encoded binary compaction only'}),{mode:0o600});
   recovered++;evidence.push({id:p.id,status:'recovered',context_chars:chars,base,head,files:files.length,zero_context:zeroContext});
  }catch{unavailable++;evidence.push({id:p.id,status:'pinned-local-evidence-unavailable'});}
  if((recovered+tooLarge+unavailable)%20===0)console.log(JSON.stringify({processed:recovered+tooLarge+unavailable,recovered,tooLarge,unavailable}));
 }
 fs.writeFileSync(path.join(dir,'audit.json'),JSON.stringify({created_at:new Date().toISOString(),run_id:runId,recovered,tooLarge,unavailable,evidence},null,2),{mode:0o600});
 console.log(JSON.stringify({complete:true,run_id:runId,recovered,tooLarge,unavailable,directory:dir}));
}
if(process.argv[1]?.endsWith('repair-pr-history-context.ts'))main().catch(()=>{console.error('Context repair failed; no unverified context was queued');process.exitCode=1;});
