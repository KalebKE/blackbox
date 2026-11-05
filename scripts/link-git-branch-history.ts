/** Attribute billed requests using observed Git checkout intervals, never nearest commits or time shares. */
import fs from 'node:fs';import path from 'node:path';import os from 'node:os';import crypto from 'node:crypto';import {execFileSync} from 'node:child_process';
import {withStore} from '../src/lib/store';import {realOrSelf} from '../src/lib/config';
import {addLinks,recordSessionContexts} from '../src/lib/deliveries/ledger';import type {DeliveryLink,PullRequestSnapshot} from '../src/lib/deliveries/types';
import {githubRepo,type BranchPR} from './link-codex-pr-history';
export interface BranchInterval {branch:string;from:number;to:number;shas:string[]}
export function branchIntervals(text:string,currentBranch:string|null,observedUntil:number):BranchInterval[] {
 const entries=text.split('\n').flatMap(line=>{const m=line.match(/^([a-f0-9]{40}) ([a-f0-9]{40}) .* (\d{10}) [+-]\d{4}\t(.*)$/);return m?[{old:m[1],sha:m[2],at:Number(m[3])*1000,message:m[4]}]:[];});
 const result:BranchInterval[]=[];let active:BranchInterval|null=null,last:typeof entries[number]|undefined;
 const close=(at:number)=>{if(active&&at>active.from)result.push({...active,to:at});active=null;};
 for(const entry of entries){
  if(last&&(entry.old!==last.sha||entry.at<last.at))close(last.at);
  const checkout=entry.message.match(/^checkout: moving from \S+ to (\S+)$/),finish=entry.message.match(/^rebase \(finish\): returning to refs\/heads\/(\S+)$/);
  if(checkout||finish){close(entry.at);const branch=checkout?.[1]??finish![1];if(!/^[a-f0-9]{7,40}$|^HEAD$/.test(branch))active={branch,from:entry.at,to:entry.at,shas:[]};}
  else if(/^rebase \(start\):|^checkout:/.test(entry.message))close(entry.at);
  if(active)active.shas.push(entry.sha);last=entry;
 }
 if(last){
  if(active)close(active.branch===currentBranch?Math.max(last.at,observedUntil):last.at);
  // A newly created worktree with no checkout has an explicit HEAD ref. Its
  // initial zero-SHA creation and uninterrupted log corroborate that branch.
  else if(currentBranch&&entries[0]?.old==='0'.repeat(40)&&!entries.some(e=>/checkout:|rebase \(start\):|rebase \(finish\):/.test(e.message))&&entries.every((e,i)=>!i||(e.old===entries[i-1].sha&&e.at>=entries[i-1].at))){
   result.push({branch:currentBranch,from:entries[0].at,to:Math.max(last.at,observedUntil),shas:entries.map(e=>e.sha)});
  }
 }
 return result;
}
export function intervalTarget(intervals:{from:number;to:number;id:string}[],at:number):string|null {
 const ids=new Set(intervals.filter(i=>at>i.from+1000&&at<i.to-1000).map(i=>i.id));return ids.size===1?[...ids][0]:null;
}
export function publishedHeadTarget(i:BranchInterval,repo:string,prs:Map<string,PullRequestSnapshot>):string|null {
 if(/^(main|master|develop|development|trunk|HEAD)$/.test(i.branch))return null;
 const head=i.shas.at(-1);if(!head)return null;
 const matches=[...prs.values()].filter(p=>p.repo.toLowerCase()===repo&&p.head_sha===head&&p.closed_at&&Date.parse(p.closed_at)>i.from);
 return matches.length===1?matches[0].id:null;
}
async function main(){
 const dir=path.join(os.homedir(),'.blackbox/backfills'),inventory=JSON.parse(fs.readFileSync(path.join(dir,'pr-repository-inventory.json'),'utf8')) as {root:string;origin:string}[];
 const branches=JSON.parse(fs.readFileSync(path.join(dir,'codex-branch-history/branches.json'),'utf8')) as BranchPR[];
 const prs=withStore(db=>new Map((db.prepare('SELECT id,snapshot_json FROM deliveries').all() as {id:string;snapshot_json:string}[]).map(r=>[r.id,JSON.parse(r.snapshot_json) as PullRequestSnapshot])));
 const branchIndex=new Map<string,Set<string>>();for(const b of branches){if(prs.get(b.id)?.head_sha!==b.head)continue;const key=JSON.stringify([b.repo,b.branch]),ids=branchIndex.get(key)??new Set<string>();ids.add(b.id);branchIndex.set(key,ids);}
 const commits=new Map<string,Set<string>>();for(const r of JSON.parse(fs.readFileSync(path.join(dir,'pr-commit-history/index.json'),'utf8')).entries as {sha:string;delivery_ids:string[]}[])commits.set(r.sha,new Set(r.delivery_ids));
 for(const p of prs.values())for(const sha of [p.head_sha,p.merge_sha,...p.commits])if(sha){const ids=commits.get(sha)??new Set<string>();ids.add(p.id);commits.set(sha,ids);}
 const roots=new Map<string,{from:number;to:number;id:string}[]>(),sources:{file:string;sha256:string;intervals:number}[]=[];
 function readLog(root:string,log:string,head:string,repo:string){
  if(!fs.existsSync(log)||!fs.existsSync(head))return;
  const text=fs.readFileSync(log,'utf8'),branch=fs.readFileSync(head,'utf8').trim().match(/^ref: refs\/heads\/(.+)$/)?.[1]??null;
  let live=false;try{live=realOrSelf(execFileSync('git',['-C',root,'rev-parse','--absolute-git-dir'],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim())===realOrSelf(path.dirname(head));}catch{}
  const all=branchIntervals(text,branch,live?Date.now():0),accepted=[];
  for(const i of all){const ids=branchIndex.get(JSON.stringify([repo,i.branch])),id=ids?.size===1?[...ids][0]:publishedHeadTarget(i,repo,prs);if(!id)continue;const pr=prs.get(id)!;
   if(!pr.closed_at||!i.shas.some(sha=>commits.get(sha)?.has(id)))continue;
   accepted.push({from:i.from,to:Math.min(i.to,Date.parse(pr.closed_at)),id});
  }
  if(!accepted.length)return;
  for(const alias of new Set([root,realOrSelf(root)])){const prior=roots.get(alias)??[];prior.push(...accepted);roots.set(alias,prior);}
  sources.push({file:log,sha256:crypto.createHash('sha256').update(text).digest('hex'),intervals:accepted.length});
 }
 for(const r of inventory){const repo=githubRepo(r.origin);if(!repo)continue;let common:string;try{common=execFileSync('git',['-C',r.root,'rev-parse','--path-format=absolute','--git-common-dir'],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();}catch{continue;}
  let primary=r.root;try{primary=execFileSync('git',['-C',r.root,'worktree','list','--porcelain'],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).match(/^worktree (.+)$/m)?.[1]??r.root;}catch{}
  readLog(primary,path.join(common,'logs/HEAD'),path.join(common,'HEAD'),repo);
  const worktrees=path.join(common,'worktrees');if(!fs.existsSync(worktrees))continue;
  for(const name of fs.readdirSync(worktrees)){const meta=path.join(worktrees,name);try{const gitdir=fs.readFileSync(path.join(meta,'gitdir'),'utf8').trim();readLog(path.dirname(gitdir),path.join(meta,'logs/HEAD'),path.join(meta,'HEAD'),repo);}catch{continue;}}
 }
 const prefixes=[...roots.keys()].sort((a,b)=>b.length-a.length),cwdCache=new Map<string,{from:number;to:number;id:string}[]>();
 const usage=withStore(db=>db.prepare('SELECT source,session_id,cwd,ts,dedup_key FROM usage_events WHERE cwd IS NOT NULL AND ts IS NOT NULL').all() as {source:string;session_id:string|null;cwd:string;ts:string;dedup_key:string}[]);
 const existing=withStore(db=>{const map=new Map<string,Set<string>>();for(const l of db.prepare("SELECT source_key,delivery_id FROM delivery_links WHERE kind='usage-event'").all() as {source_key:string;delivery_id:string}[]){const ids=map.get(l.source_key)??new Set<string>();ids.add(l.delivery_id);map.set(l.source_key,ids);}return map;});
 const links:DeliveryLink[]=[],sessions=new Map<string,Set<string>>();let conflicts=0;
 for(const r of usage){if(!cwdCache.has(r.cwd)){let prefix=prefixes.find(root=>r.cwd===root||r.cwd.startsWith(root+'/'));if(!prefix){const canonical=realOrSelf(r.cwd);prefix=prefixes.find(root=>canonical===root||canonical.startsWith(root+'/'));}cwdCache.set(r.cwd,prefix?roots.get(prefix)!:[]);}const id=intervalTarget(cwdCache.get(r.cwd)!,Date.parse(r.ts));if(!id)continue;
  const prior=existing.get(r.dedup_key);if(prior&&[...prior].some(p=>p!==id)){conflicts++;continue;}
  links.push({kind:'usage-event',source_key:r.dedup_key,delivery_id:id});
  if(r.session_id){const key=JSON.stringify([r.source,r.session_id]),ids=sessions.get(key)??new Set<string>();ids.add(id);sessions.set(key,ids);}
 }
 const wholeSessions=withStore(db=>db.prepare("SELECT source_key,delivery_id FROM delivery_links WHERE kind='session'").all() as {source_key:string;delivery_id:string}[]);
 for(const row of wholeSessions)if(sessions.has(row.source_key))sessions.get(row.source_key)!.add(row.delivery_id);
 if(process.argv.includes('--apply')){
  for(let start=0;start<links.length;start+=1000)addLinks(links.slice(start,start+1000));
  recordSessionContexts([...sessions].filter(([,ids])=>ids.size>1).map(([source_key,ids])=>({source_key,urls:[...ids].map(id=>prs.get(id)!.url)})));
 }
 const report={created_at:new Date().toISOString(),applied:process.argv.includes('--apply'),method:'Exact GitHub repository/PR branch, continuous checkout log and matching PR commit witness; per-request timestamp within observed branch activity, before PR closure; stronger request contexts preserved',sources,links,conflicts};
 fs.writeFileSync(path.join(dir,`git-branch-request-evidence${process.argv.includes('--apply')?'':'-preview'}.json`),JSON.stringify(report),{mode:0o600});
 console.log(JSON.stringify({complete:true,applied:report.applied,logs:sources.length,intervals:sources.reduce((n,s)=>n+s.intervals,0),requests:links.length,new_request_links:links.filter(l=>!existing.get(l.source_key)?.has(l.delivery_id)).length,PRs:new Set(links.map(l=>l.delivery_id)).size,conflicts}));
}
if(process.argv[1]?.endsWith('link-git-branch-history.ts'))main().catch(e=>{console.error(e instanceof Error?e.message:'Branch history reconciliation failed');process.exitCode=1;});
