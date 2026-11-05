/** Read-only GitHub/local-git reconciliation. No estimates or worktree changes. */
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { withStore } from '../src/lib/store';
import { deliveryId, type PullRequestSnapshot } from '../src/lib/deliveries/types';
const out=process.argv[2];if(!out)throw new Error('provide output directory');fs.mkdirSync(out,{recursive:true,mode:0o700});
const inventory=JSON.parse(fs.readFileSync('/Users/kaleb/.blackbox/backfills/pr-repository-inventory.json','utf8')) as {project:string;root:string;origin:string}[];
const frozenUnits=path.join(out,'units.json');
const units=(fs.existsSync(frozenUnits)?JSON.parse(fs.readFileSync(frozenUnits,'utf8')):withStore(db=>db.prepare("SELECT id,project,ref,title,points,delivered_at FROM work_units WHERE source='git' ORDER BY delivered_at DESC").all())) as {id:number;project:string;ref:string;title:string;points:number;delivered_at:string}[];
if(!fs.existsSync(frozenUnits))fs.writeFileSync(frozenUnits,JSON.stringify(units),{mode:0o600});
const personal=execFileSync('gh',['auth','token','--user','KalebKE'],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();
const org=execFileSync('gh',['auth','token'],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();
const fields=`number title body url state createdAt updatedAt closedAt mergedAt headRefOid baseRefOid baseRefName mergeCommit{oid parents(first:1){nodes{oid}}} repository{databaseId nameWithOwner defaultBranchRef{name}} closingIssuesReferences(first:20){totalCount nodes{number title body}}`;
function git(root:string,args:string[],maxBuffer=32*1024*1024){return execFileSync('git',['-C',root,...args],{encoding:'utf8',stdio:['ignore','pipe','ignore'],maxBuffer}).trimEnd();}
type PR={number:number;title:string;body:string;url:string;state:string;createdAt:string;updatedAt:string;closedAt:string|null;mergedAt:string|null;headRefOid:string;baseRefOid:string;baseRefName:string;mergeCommit:{oid:string;parents:{nodes:{oid:string}[]}}|null;repository:{databaseId:number;nameWithOwner:string;defaultBranchRef:{name:string}|null};closingIssuesReferences:{totalCount:number;nodes:{number:number;title:string;body:string}[]}};
async function request(url:string,init:RequestInit):Promise<Response>{
 for(let attempt=0;attempt<4;attempt++){
  try{const r=await fetch(url,{...init,signal:AbortSignal.timeout(60000)});if(![429,502,503,504].includes(r.status)||attempt===3)return r;}
  catch(e){if(attempt===3)throw e;}
  await new Promise(resolve=>setTimeout(resolve,1000*2**attempt));
 }
 throw new Error('GitHub unavailable');
}
async function main(){
 let mapped=0,unmapped=0;
 for(const repo of inventory){
  const match=repo.origin.match(/github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?$/);if(!match)continue;const owner=match[1],name=match[2],token=owner==='KalebKE'?personal:org;
  const rows=units.filter(u=>u.project===repo.project);const prs=new Map<number,{pr:PR;refs:string[];unit_ids:number[]}>();const misses:unknown[]=[];
  const cacheDir=path.join(out,'github',owner,name);fs.mkdirSync(cacheDir,{recursive:true});
  for(let start=0;start<rows.length;start+=40){
   const group=rows.slice(start,start+40);const batchKey=group.map(u=>u.ref).join('|');const file=path.join(cacheDir,'batch-'+crypto.createHash('sha256').update(batchKey).digest('hex')+'.json');
   const legacyFile=path.join(cacheDir,`page-${start}.json`);
   if(!fs.existsSync(file)&&fs.existsSync(legacyFile)){const old=JSON.parse(fs.readFileSync(legacyFile,'utf8'));if(group.every((u,i)=>!old[`c${i}`]||old[`c${i}`].oid.startsWith(u.ref.split('@').at(-1)!)))fs.copyFileSync(legacyFile,file);}
   let data:Record<string,{oid:string;associatedPullRequests:{totalCount:number;nodes:PR[]}}|null>;
   if(fs.existsSync(file))data=JSON.parse(fs.readFileSync(file,'utf8'));
   else{
    const objects=group.map((u,i)=>{const sha=u.ref.split('@').at(-1)!;if(!/^[0-9a-f]{7,64}$/.test(sha))throw new Error('invalid stored git reference');return `c${i}:object(expression:${JSON.stringify(sha)}){... on Commit{oid associatedPullRequests(first:10){totalCount nodes{${fields}}}}}`;}).join('\n');
    const response=await request('https://api.github.com/graphql',{method:'POST',headers:{Authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({query:`query{repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){${objects}} rateLimit{cost remaining resetAt}}`}),signal:AbortSignal.timeout(60000)});
    if(!response.ok)throw new Error(`GitHub HTTP ${response.status} for ${owner}/${name}`);
    const result=await response.json() as {data?:{repository:typeof data;rateLimit:{cost:number;remaining:number;resetAt:string}};errors?:{type?:string}[]};
    if(!result.data?.repository){console.log(JSON.stringify({repo:`${owner}/${name}`,error:'GitHub repository unavailable',errors:result.errors?.map(e=>e.type)}));misses.push(...group.map(u=>({ref:u.ref,reason:'GitHub repository unavailable'})));continue;}
    data=result.data.repository;fs.writeFileSync(file,JSON.stringify(data),{mode:0o600});
    if(result.data.rateLimit.remaining<100)throw new Error(`GitHub quota low; resume after ${result.data.rateLimit.resetAt}`);
   }
   group.forEach((unit,i)=>{const commit=data[`c${i}`];if(!commit||!commit.associatedPullRequests.nodes.length){misses.push({ref:unit.ref,reason:commit?'No associated PR':'Commit absent on GitHub'});unmapped++;return;}
    if(commit.associatedPullRequests.totalCount>10){misses.push({ref:unit.ref,reason:'PR association exceeds page limit'});unmapped++;return;}
    mapped++;
    for(const pr of commit.associatedPullRequests.nodes){const existing=prs.get(pr.number)??{pr,refs:[],unit_ids:[]};existing.refs.push(unit.ref);existing.unit_ids.push(unit.id);prs.set(pr.number,existing);}
   });
  }
  let saved=0;
  const snapshotDir=path.join(out,'snapshots');fs.mkdirSync(snapshotDir,{recursive:true});
  for(const {pr,refs,unit_ids} of prs.values()){
   const id=deliveryId(pr.repository.databaseId,pr.number),file=path.join(snapshotDir,id.replaceAll(':','-')+'.json');
   if(fs.existsSync(file)&&(!process.argv.includes('--refresh-context')||JSON.parse(fs.readFileSync(file,'utf8')).snapshot.context_complete!==false)){const previous=JSON.parse(fs.readFileSync(file,'utf8'));fs.writeFileSync(file+'.tmp',JSON.stringify({...previous,work_refs:refs,work_unit_ids:unit_ids}),{mode:0o600});fs.renameSync(file+'.tmp',file);saved++;continue;}
   const merge=pr.mergeCommit?.oid;const base=pr.mergeCommit?.parents.nodes[0]?.oid??pr.baseRefOid;
   let contextComplete=true;const errors:string[]=[];let files:PullRequestSnapshot['files']=[];
   if(merge){try{
    // Verify local objects before reading the actual delivered first-parent diff.
    git(repo.root,['cat-file','-e',merge+'^{commit}']);git(repo.root,['cat-file','-e',base+'^{commit}']);
    const num=git(repo.root,['diff','--find-renames','--numstat','-z',base,merge]).split('\0');
    for(let i=0;i<num.length;i++){if(!num[i])continue;const [a,d,...rest]=num[i].split('\t');let filename=rest.join('\t');if(!filename){i++;filename=num[++i];}files.push({filename,status:a==='-'?'binary':'modified',additions:Number(a)||0,deletions:Number(d)||0});}
    const patch=git(repo.root,['diff','--find-renames','--no-ext-diff','--no-textconv','--patch',base,merge],32*1024*1024);
    const blocks=patch.split(/^diff --git /m).slice(1);
    if(blocks.length!==files.length)throw new Error('Cannot match diff metadata to file patches');
    files=files.map((f,i)=>({...f,patch:/(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json|yarn\.lock|Cargo\.lock|Gemfile\.lock)$|(?:^|\/)archunit_store\//.test(f.filename)
      ? '[Mechanically generated lock/cache content omitted; path and change counts retained. This is not new production behavior.]'
      : 'diff --git '+blocks[i]}));
    if(files.reduce((n,f)=>n+(f.patch?.length??0),0)>650000){files=files.map(f=>({...f,patch:undefined}));throw new Error('Delivered source patch exceeds context budget');}
   }catch(e){contextComplete=false;errors.push(e instanceof Error&&e.message.startsWith('Delivered ')?e.message:'Local delivered diff unavailable or incomplete');}}
   else {contextComplete=false;errors.push('No delivered merge revision; no historical output credit');}
   if(pr.closingIssuesReferences.totalCount>20){contextComplete=false;errors.push('Closing issue context exceeds page limit');}
   const snapshot:PullRequestSnapshot={id,repo_id:String(pr.repository.databaseId),repo:pr.repository.nameWithOwner,number:pr.number,url:pr.url,title:pr.title,body:pr.body??'',state:pr.state==='OPEN'?'open':'closed',created_at:pr.createdAt,updated_at:pr.updatedAt,closed_at:pr.closedAt,merged_at:pr.mergedAt,merge_sha:merge??null,base_sha:base,head_sha:pr.headRefOid,base_branch:pr.baseRefName,delivery_branch:pr.repository.defaultBranchRef?.name??pr.baseRefName,synced_at:new Date().toISOString(),commits:[...new Set([pr.headRefOid,...(merge?[merge]:[])])],checks:[],audit_complete:false,regression_refs:[],integrity_findings:[],files,linked_issues:pr.closingIssuesReferences.nodes,context_complete:contextComplete,sync_errors:errors};
   fs.writeFileSync(file,JSON.stringify({snapshot,work_refs:refs,work_unit_ids:unit_ids,root:repo.root,provenance:'GitHub associatedPullRequests + local delivered merge-vs-first-parent diff'}),{mode:0o600});saved++;
  }
  fs.writeFileSync(path.join(out,`${owner}-${name}-unmapped.json`),JSON.stringify(misses,null,2),{mode:0o600});
  console.log(JSON.stringify({repo:`${owner}/${name}`,work_records:rows.length,unique_prs:prs.size,saved,unmapped:misses.length,total_mapped_records:mapped}));
 }
 console.log(JSON.stringify({prepared:true,mapped_records:mapped,unmapped_records:unmapped,out}));
}
main().catch(e=>{console.error(e instanceof Error?e.message:'preparation failed');process.exitCode=1;});
