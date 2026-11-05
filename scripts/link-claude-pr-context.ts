/** Billed-request attribution from explicit app PR context and delegated-task parent IDs. */
import fs from 'node:fs';import path from 'node:path';import readline from 'node:readline';import os from 'node:os';import {execFileSync} from 'node:child_process';
import {paths,realOrSelf} from '../src/lib/config';import {withStore} from '../src/lib/store';
import {addLinks,recordSessionContexts,revokeUsageLinks} from '../src/lib/deliveries/ledger';import type {DeliveryLink} from '../src/lib/deliveries/types';
import type {PullRequestSnapshot} from '../src/lib/deliveries/types';import {githubRepo,type BranchPR} from './link-codex-pr-history';
export function requestBranchURL(row:Record<string,unknown>,repo:string|null,index:Map<string,Set<string>>,prs:Map<string,PullRequestSnapshot>):string|null {
 if(row.type!=='assistant'||!repo||typeof row.gitBranch!=='string'||/^(main|master|develop|development|trunk|HEAD)$/.test(row.gitBranch))return null;
 const ids=index.get(JSON.stringify([repo,row.gitBranch]));if(ids?.size!==1)return null;
 const pr=prs.get([...ids][0]),ts=typeof row.timestamp==='string'?Date.parse(row.timestamp):NaN;
 return pr?.closed_at&&row.gitBranch!==pr.base_branch&&Number.isFinite(ts)&&ts<=Date.parse(pr.closed_at)?pr.url:null;
}
export function contextURL(row:Record<string,unknown>):string|null|undefined{
 if(row.type!=='pr-link')return undefined;
 return typeof row.prUrl==='string'&&/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(row.prUrl)?row.prUrl:null;
}
export interface ContextNode {contexts?:Set<string>|null;parents:Set<string>;sources:Set<string>}
export function resolveContexts(nodes:Map<string,ContextNode>):Map<string,Set<string>>{
 const result=new Map<string,Set<string>>();
 function resolve(id:string,visiting:Set<string>):Set<string>{
  const done=result.get(id);if(done)return done;
  const node=nodes.get(id);if(!node||visiting.has(id)||visiting.size>512)return new Set();
  if(node.contexts!==undefined){const urls=new Set(node.contexts??[]);result.set(id,urls);return urls;}
  const next=new Set(visiting);next.add(id);const urls=new Set<string>();
  for(const parent of node.sources.size?node.sources:node.parents)for(const u of resolve(parent,next))urls.add(u);
  result.set(id,urls);return urls;
 }
 for(const id of nodes.keys())resolve(id,new Set());return result;
}
async function main(){
 const snapshots=withStore(db=>(db.prepare('SELECT snapshot_json FROM deliveries').all() as {snapshot_json:string}[]).map(r=>JSON.parse(r.snapshot_json) as PullRequestSnapshot));
 const prs=new Map(snapshots.map(p=>[p.url.toLowerCase(),p.id])),byId=new Map(snapshots.map(p=>[p.id,p]));
 const branchFile=path.join(os.homedir(),'.blackbox/backfills/codex-branch-history/branches.json'),branchIndex=new Map<string,Set<string>>();
 if(fs.existsSync(branchFile))for(const b of JSON.parse(fs.readFileSync(branchFile,'utf8')) as BranchPR[]){if(byId.get(b.id)?.head_sha!==b.head)continue;const key=JSON.stringify([b.repo,b.branch]),ids=branchIndex.get(key)??new Set<string>();ids.add(b.id);branchIndex.set(key,ids);}
 const repoCache=new Map<string,string|null>();
 const inventoryFile=path.join(os.homedir(),'.blackbox/backfills/pr-repository-inventory.json');
 const roots=(fs.existsSync(inventoryFile)?JSON.parse(fs.readFileSync(inventoryFile,'utf8')):[]) as {root:string;origin:string}[];
 function repoFor(cwd:string):string|null {if(repoCache.has(cwd))return repoCache.get(cwd)!;let repo:string|null=null;
  try{repo=githubRepo(execFileSync('git',['-C',cwd,'config','--get','remote.origin.url'],{encoding:'utf8',stdio:['ignore','pipe','ignore'],timeout:2000}).trim());}catch{
   const candidates=new Set(roots.filter(r=>[r.root,realOrSelf(r.root)].some(root=>cwd===root||cwd.startsWith(root+'/'))).map(r=>githubRepo(r.origin)).filter(Boolean));if(candidates.size===1)repo=[...candidates][0]!;
  }repoCache.set(cwd,repo);return repo;
 }
 const usage=withStore(db=>db.prepare("SELECT dedup_key,source,session_id FROM usage_events WHERE dedup_key LIKE 'claude:%'").all() as {dedup_key:string;source:string;session_id:string}[]);
 const usageByKey=new Map(usage.map(r=>[r.dedup_key,r]));
 const known=new Set(usage.map(r=>r.dedup_key)),sources=new Map<string,Set<string>>();for(const u of usage){const set=sources.get(u.session_id)??new Set<string>();set.add(u.source);sources.set(u.session_id,set);}
 async function* walk(dir:string):AsyncGenerator<string>{if(!fs.existsSync(dir))return;for(const e of fs.readdirSync(dir,{withFileTypes:true})){const f=path.join(dir,e.name);if(e.isDirectory())yield* walk(f);else if(e.isFile()&&e.name.endsWith('.jsonl'))yield f;}}
 const nodes=new Map<string,ContextNode>(),requests=new Map<string,Set<string>>();let files=0;
 for await(const file of walk(paths.claudeRoot())){
  let active:string|null|undefined,branch:string|undefined,session:string|undefined,explicit=false;const contexts=new Set<string>();
  for await(const line of readline.createInterface({input:fs.createReadStream(file),crlfDelay:Infinity})){let r;try{r=JSON.parse(line);}catch{continue;}
   session=r.sessionId??r.session_id??session;const url=contextURL(r);
   if(url!==undefined){active=url;explicit=true;if(url)contexts.add(url);branch=typeof r.gitBranch==='string'?r.gitBranch:branch;continue;}
   if(typeof r.gitBranch==='string'&&r.type==='assistant'){if(branch&&r.gitBranch!==branch){active=null;explicit=false;}branch=r.gitBranch;}
   if(typeof r.uuid!=='string')continue;
   const node=nodes.get(r.uuid)??{parents:new Set<string>(),sources:new Set<string>()};
   const inferred=!explicit&&typeof r.cwd==='string'?requestBranchURL(r,repoFor(r.cwd),branchIndex,byId):null;
   const current=active??inferred;
   if(current){const set=node.contexts??new Set<string>();set.add(current);node.contexts=set;contexts.add(current);}else if((active===null||(r.type==='assistant'&&typeof r.gitBranch==='string'))&&node.contexts===undefined)node.contexts=null;
   if(typeof r.parentUuid==='string')node.parents.add(r.parentUuid);if(typeof r.sourceToolAssistantUUID==='string')node.sources.add(r.sourceToolAssistantUUID);
   nodes.set(r.uuid,node);
   if(r.type==='assistant'&&r.message?.id&&r.requestId){const key=`claude:${r.message.id}:${r.requestId}`;if(known.has(key)){const ids=requests.get(key)??new Set<string>();ids.add(r.uuid);requests.set(key,ids);}}
  }
  if(session&&contexts.size)recordSessionContexts([...(sources.get(session)??[])].map(source=>({source_key:JSON.stringify([source,session]),urls:[...contexts]})));
  files++;if(files%100===0)console.log(JSON.stringify({files,requests:requests.size,context_nodes:nodes.size}));
 }
 const resolved=resolveContexts(nodes),links:DeliveryLink[]=[],targetPRs=new Set<string>(),conflicts:string[]=[],inheritedContexts=new Map<string,Set<string>>();let attributed=0;
 for(const [key,ids] of requests){const urls=new Set<string>();for(const id of ids)for(const u of resolved.get(id)??[])urls.add(u);
  const usageRow=usageByKey.get(key)!;const sessionKey=JSON.stringify([usageRow.source,usageRow.session_id]);const sessionURLs=inheritedContexts.get(sessionKey)??new Set<string>();for(const u of urls)sessionURLs.add(u);inheritedContexts.set(sessionKey,sessionURLs);
  if(urls.size>1){conflicts.push(key);continue;}
  for(const u of urls){const id=prs.get(u.toLowerCase());if(id){links.push({kind:'usage-event',source_key:key,delivery_id:id});targetPRs.add(id);}}
  if(urls.size)attributed++;
 }
 recordSessionContexts([...inheritedContexts].map(([source_key,urls])=>({source_key,urls:[...urls]})));
 const revoked=revokeUsageLinks(conflicts);
 for(let i=0;i<links.length;i+=1000)addLinks(links.slice(i,i+1000));
 console.log(JSON.stringify({complete:true,files,requests:requests.size,context_requests:attributed,request_links:links.length,conflicts:conflicts.length,revoked,PRs:targetPRs.size}));
}
if(process.argv[1]?.endsWith('link-claude-pr-context.ts'))main().catch(e=>{console.error(e instanceof Error?e.message:'Context reconciliation failed');process.exitCode=1;});
