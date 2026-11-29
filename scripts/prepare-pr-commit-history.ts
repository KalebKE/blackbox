/** Read local branch commits and archived CI revisions; preserve all ambiguous membership. */
import fs from 'node:fs';import path from 'node:path';import os from 'node:os';import {execFileSync} from 'node:child_process';
import {withStore} from '../src/lib/store';import {withLegacyEventsDb} from '../src/lib/db';import {hash} from '../src/lib/deliveries/ledger';
import {aliasRepoId} from '../src/lib/repo-tags';import type {PullRequestSnapshot} from '../src/lib/deliveries/types';
import {githubRepo} from './link-codex-pr-history';import {archivedPRTarget} from './link-crew-pr-history';
async function main(){
 const dir=path.join(os.homedir(),'.blackbox/backfills/pr-commit-history');fs.mkdirSync(dir,{recursive:true,mode:0o700});
 const inventory=JSON.parse(fs.readFileSync(path.join(os.homedir(),'.blackbox/backfills/pr-repository-inventory.json'),'utf8')) as {root:string;origin:string}[];
 const roots=new Map(inventory.flatMap(r=>{const repo=githubRepo(r.origin);return repo?[[repo,r.root] as const]:[];}));
 const prs=withStore(db=>db.prepare('SELECT snapshot_json FROM deliveries').all() as {snapshot_json:string}[]).map(r=>JSON.parse(r.snapshot_json) as PullRequestSnapshot);
 const byRepo=new Map<string,PullRequestSnapshot[]>(),targets=new Map<string,Set<string>>(),index=new Map<string,Set<string>>();
 function add(sha:string,id:string){if(!/^[a-f0-9]{40}$/.test(sha))return;const set=targets.get(sha)??new Set<string>();set.add(id);targets.set(sha,set);}
 for(const p of prs){const list=byRepo.get(p.repo)??[];list.push(p);byRepo.set(p.repo,list);const key=JSON.stringify([aliasRepoId(p.repo.split('/').at(-1)!),p.number]),ids=index.get(key)??new Set<string>();ids.add(p.id);index.set(key,ids);}
 for(const [repo,rows] of byRepo){
  const file=path.join(dir,hash(rows.map(p=>[p.id,p.base_sha,p.head_sha]))+'.json');let result:{sha:string;id:string}[]=[];let unavailable=0;
  if(fs.existsSync(file))result=JSON.parse(fs.readFileSync(file,'utf8'));
  else {
   const root=roots.get(repo.toLowerCase());
   for(const p of rows){if(!root){unavailable++;continue;}try{const commits=execFileSync('git',['-C',root,'rev-list','--max-count=1000',`${p.base_sha}..${p.head_sha}`],{encoding:'utf8',stdio:['ignore','pipe','ignore'],timeout:5000,maxBuffer:100000}).trim().split('\n');for(const sha of commits)if(/^[a-f0-9]{40}$/.test(sha))result.push({sha,id:p.id});}catch{unavailable++;}}
   fs.writeFileSync(file,JSON.stringify(result),{mode:0o600});
  }
  for(const r of result)add(r.sha,r.id);console.log(JSON.stringify({repo,commit_memberships:result.length,unavailable}));
 }
 const archived=withLegacyEventsDb(db=>db.prepare("SELECT work_item_id,repo_id,event_type,payload_json,sha FROM work_item_events_archive WHERE sha IS NOT NULL OR event_type IN ('ci_passed','ci_failed','ci_fix_dispatched','ci_fix_exhausted') UNION ALL SELECT work_item_id,repo_id,event_type,payload_json,sha FROM work_item_events WHERE sha IS NOT NULL OR event_type IN ('ci_passed','ci_failed','ci_fix_dispatched','ci_fix_exhausted')").all() as {work_item_id:string;repo_id:string;event_type:string;payload_json:string;sha:string|null}[]);
 let archiveMemberships=0;
 for(const r of archived){const target=archivedPRTarget(r,index);if(!target)continue;const p=JSON.parse(r.payload_json),sha=p.head_sha??r.sha;if(r.sha&&p.head_sha&&r.sha!==p.head_sha)continue;if(typeof sha==='string'&&/^[a-f0-9]{40}$/.test(sha)){add(sha,target.delivery_id);archiveMemberships++;}}
 const entries=[...targets].map(([sha,ids])=>({sha,delivery_ids:[...ids].sort()}));
 fs.writeFileSync(path.join(dir,'index.json'),JSON.stringify({created_at:new Date().toISOString(),method:'local base..head branch ancestry and explicit archived PR CI head revisions',entries}),{mode:0o600});
 console.log(JSON.stringify({complete:true,commits:entries.length,ambiguous_commits:entries.filter(r=>r.delivery_ids.length>1).length,archive_memberships:archiveMemberships}));
}
if(process.argv[1]?.endsWith('prepare-pr-commit-history.ts'))main().catch(e=>{console.error(e instanceof Error?e.message:'Commit evidence failed');process.exitCode=1;});
