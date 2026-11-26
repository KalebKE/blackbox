/** Recover exact repository/branch identities without allocating by time or token share. */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import Database from 'better-sqlite3';
import {paths} from '../src/lib/config';
import {withStore} from '../src/lib/store';
import {deliveryConfig} from '../src/lib/deliveries/config';
import {addLinks,hash} from '../src/lib/deliveries/ledger';
import type {PullRequestSnapshot} from '../src/lib/deliveries/types';

export interface BranchPR {id:string;repo:string;branch:string;head:string}
export interface Thread {id:string;source:string;git_branch:string|null;git_origin_url:string|null;created_at:number;updated_at:number}
export function githubRepo(origin:string|null):string|null {
 if(!origin)return null;
 const ssh=origin.match(/^(?:git@)?github\.com:([\w.-]+\/[\w.-]+?)(?:\.git)?$/i);
 if(ssh)return ssh[1].toLowerCase();
 try{const u=new URL(origin);return u.hostname.toLowerCase()==='github.com'&&/^\/[\w.-]+\/[\w.-]+?(?:\.git)?\/?$/.test(u.pathname)?u.pathname.replace(/^\//,'').replace(/\.git\/?$/,'').replace(/\/$/,'').toLowerCase():null;}catch{return null;}
}
export function branchTarget(thread:Thread,index:Map<string,Set<string>>,prs:Map<string,PullRequestSnapshot>):string|null {
 const repo=githubRepo(thread.git_origin_url),branch=thread.git_branch;
 if(!repo||!branch||/^(main|master|develop|development|trunk|HEAD)$/.test(branch))return null;
 const ids=index.get(JSON.stringify([repo,branch]));if(ids?.size!==1)return null;
 const id=[...ids][0],pr=prs.get(id);
 // A session continuing after closure can have moved on to another task.
 if(!pr?.closed_at||branch===pr.base_branch||thread.updated_at*1000>Date.parse(pr.closed_at)||thread.created_at*1000>Date.parse(pr.closed_at))return null;
 return id;
}
export function parentThread(source:string):string|null {
 try{const p=JSON.parse(source)?.subagent?.thread_spawn?.parent_thread_id;return typeof p==='string'?p:null;}catch{return null;}
}

async function main(){
 const prs=withStore(db=>new Map((db.prepare('SELECT id,snapshot_json FROM deliveries').all() as {id:string;snapshot_json:string}[]).map(r=>[r.id,JSON.parse(r.snapshot_json) as PullRequestSnapshot])));
 const dir=path.join(os.homedir(),'.blackbox/backfills/codex-branch-history');fs.mkdirSync(dir,{recursive:true,mode:0o700});
 const byRepo=new Map<string,PullRequestSnapshot[]>();for(const pr of prs.values()){const list=byRepo.get(pr.repo)??[];list.push(pr);byRepo.set(pr.repo,list);}
 const branches:BranchPR[]=[];
 const accounts=deliveryConfig(false).github_accounts??{},tokens=new Map<string,string>();
 for(const [repo,rows] of byRepo){
  const [owner,name]=repo.split('/');let saved=0;
  for(let start=0;start<rows.length;start+=80){
   const batch=rows.slice(start,start+80),file=path.join(dir,hash(batch.map(p=>[p.id,p.head_sha]))+'.json');
   let data:Record<string,{number:number;headRefName:string;headRefOid:string;headRepository:{nameWithOwner:string}|null}|null>;
   if(fs.existsSync(file))data=JSON.parse(fs.readFileSync(file,'utf8'));
   else {
    const account=accounts[repo]??(owner==='KalebKE'?'KalebKE':'');
    if(!tokens.has(account))tokens.set(account,execFileSync('gh',['auth','token',...(account?['--user',account]:[])],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim());
    const query=`query{repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){${batch.map((p,i)=>`p${i}:pullRequest(number:${p.number}){number headRefName headRefOid headRepository{nameWithOwner}}`).join(' ')}} rateLimit{remaining resetAt}}`;
    const r=await fetch('https://api.github.com/graphql',{method:'POST',headers:{Authorization:`Bearer ${tokens.get(account)}`,'content-type':'application/json'},body:JSON.stringify({query}),signal:AbortSignal.timeout(60000)});
    if(!r.ok)throw new Error(`GitHub HTTP ${r.status}`);
    const result=await r.json() as {data?:{repository:typeof data;rateLimit:{remaining:number;resetAt:string}};errors?:unknown[]};
    if(!result.data?.repository||result.errors)throw new Error(`Incomplete GitHub branch response for ${repo}`);
    data=result.data.repository;fs.writeFileSync(file,JSON.stringify(data),{mode:0o600});
    if(result.data.rateLimit.remaining<100)throw new Error(`GitHub quota low; resume after ${result.data.rateLimit.resetAt}`);
   }
   batch.forEach((p,i)=>{const b=data[`p${i}`];if(b&&b.headRefOid===p.head_sha&&b.headRepository){branches.push({id:p.id,repo:b.headRepository.nameWithOwner.toLowerCase(),branch:b.headRefName,head:b.headRefOid});saved++;}});
  }
  console.log(JSON.stringify({repo,branch_records:saved}));
 }
 fs.writeFileSync(path.join(dir,'branches.json'),JSON.stringify(branches),{mode:0o600});
 const index=new Map<string,Set<string>>();for(const b of branches){const key=JSON.stringify([b.repo,b.branch]),set=index.get(key)??new Set<string>();set.add(b.id);index.set(key,set);}
 const statePath=path.join(path.dirname(paths.codexRoot()),'state_5.sqlite');
 const state=new Database(statePath,{readonly:true,fileMustExist:true});
 const threads=state.prepare('SELECT id,source,git_branch,git_origin_url,created_at,updated_at FROM threads').all() as Thread[];state.close();const threadById=new Map(threads.map(t=>[t.id,t]));
 const usage=withStore(db=>db.prepare("SELECT source,session_id,MAX(unixepoch(ts)) AS last_used_at FROM usage_events WHERE agent='codex' AND session_id IS NOT NULL GROUP BY source,session_id").all() as {source:string;session_id:string;last_used_at:number|null}[]);
 const lastUsed=new Map<string,number>();for(const row of usage)if(row.last_used_at!==null)lastUsed.set(row.session_id,Math.max(lastUsed.get(row.session_id)??0,row.last_used_at));
 // Thread metadata can be edited or archived long after coding ended. Use the
 // actual billed-event boundary, not the UI record's modification timestamp.
 for(const t of threads)t.updated_at=lastUsed.get(t.id)??t.updated_at;
 const sources=new Map<string,string[]>();for(const row of usage){const list=sources.get(row.session_id)??[];list.push(row.source);sources.set(row.session_id,list);}
 const prior=withStore(db=>db.prepare("SELECT source_key,delivery_id FROM delivery_links WHERE kind='session'").all() as {source_key:string;delivery_id:string}[]);
 const existing=new Map<string,Set<string>>();for(const p of prior){const ids=existing.get(p.source_key)??new Set<string>();ids.add(p.delivery_id);existing.set(p.source_key,ids);}
 const targets=new Map<string,string>();let conflicts=0;
 for(const t of threads){const id=branchTarget(t,index,prs);if(!id||!sources.has(t.id))continue;
  if(sources.get(t.id)!.some(s=>[...(existing.get(JSON.stringify([s,t.id]))??[])].some(p=>p!==id))){conflicts++;continue;}
  targets.set(t.id,id);
 }
 let inherited=0;
 for(let depth=0;depth<16;depth++){let added=0;for(const t of threads){if(targets.has(t.id)||!sources.has(t.id))continue;const parent=parentThread(t.source),id=parent?targets.get(parent):undefined;if(!id)continue;
   const pr=prs.get(id)!;
   const parentRow=threadById.get(parent!)!;
   if(!pr.closed_at||t.updated_at*1000>Date.parse(pr.closed_at)||githubRepo(t.git_origin_url)!==githubRepo(parentRow.git_origin_url)||(t.git_branch&&t.git_branch!==parentRow.git_branch))continue;
   if(sources.get(t.id)!.some(s=>[...(existing.get(JSON.stringify([s,t.id]))??[])].some(p=>p!==id)))continue;
   targets.set(t.id,id);added++;inherited++;
  }if(!added)break;}
 const evidence=[...targets].flatMap(([session_id,delivery_id])=>sources.get(session_id)!.map(source=>({kind:'session' as const,source_key:JSON.stringify([source,session_id]),delivery_id})));
 fs.writeFileSync(path.join(dir,'evidence.json'),JSON.stringify({created_at:new Date().toISOString(),method:'exact unique PR head branch plus GitHub repository; sessions end by PR closure; explicit child-session ancestry',evidence},null,2),{mode:0o600});
 if(!process.argv.includes('--dry-run'))addLinks(evidence);
 console.log(JSON.stringify({complete:true,dry_run:process.argv.includes('--dry-run'),threads:threads.length,branch_records:branches.length,sessions:targets.size,inherited,links:evidence.length,PRs:new Set(targets.values()).size,conflicts}));
}
if(process.argv[1]?.endsWith('link-codex-pr-history.ts'))main().catch(e=>{console.error(e instanceof Error?e.message:'Codex reconciliation failed');process.exitCode=1;});
