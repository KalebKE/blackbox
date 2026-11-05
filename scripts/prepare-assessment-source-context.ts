/** Resolve only explicitly named missing source at the PR's pinned revisions. */
import fs from 'node:fs';import path from 'node:path';import os from 'node:os';import {execFileSync} from 'node:child_process';
import {withStore} from '../src/lib/store';import {deliveryConfig} from '../src/lib/deliveries/config';import {fixedEvidence,containsCredential} from '../src/lib/deliveries/fixed-assessor';import type {PullRequestSnapshot} from '../src/lib/deliveries/types';
import {githubRepo} from './link-codex-pr-history';import {redactEvidence} from './redact-pr-assessment-evidence';
const sourcePattern=/\.(?:[cm]?[jt]sx?|kts?|java|swift|py|rs|go|exs?|cs|rb|cpp|c|h)$/;
export function requestedSourcePaths(missing:string[],tree:string[]):string[]{
 const text=missing.join('\n'),paths=new Set<string>(),tokens=new Set<string>(text.match(/\b[A-Za-z_][A-Za-z0-9_]{3,}\b/g)??[]);
 for(const p of tree){if(!sourcePattern.test(p)||containsCredential(p))continue;
  const basename=path.basename(p),stem=basename.replace(/\.[^.]+$/,'');
  if(text.includes(p)||(text.includes(basename)&&tree.filter(other=>path.basename(other)===basename).length===1))paths.add(p);
  else if(stem.length>=4&&tokens.has(stem)&&tree.filter(other=>path.basename(other).replace(/\.[^.]+$/,'')===stem).length===1)paths.add(p);
 }
 return [...paths].sort().slice(0,5);
}
function main(){
 const run=process.argv[2];if(!run)throw new Error('Provide existing historical run ID');const cfg=deliveryConfig(),baseDir=path.join(os.homedir(),'.blackbox/backfills'),out=path.join(baseDir,'assessment-source-context-'+Date.now());fs.mkdirSync(path.join(out,'snapshots'),{recursive:true,mode:0o700});
 const inventory=JSON.parse(fs.readFileSync(path.join(baseDir,'pr-repository-inventory.json'),'utf8')) as {root:string;origin:string}[],roots=new Map(inventory.flatMap(r=>{const name=githubRepo(r.origin);return name?[[name,r.root] as const]:[];}));
 const rows=withStore(db=>db.prepare("SELECT d.snapshot_json,a.result_json FROM delivery_backfill_jobs j JOIN deliveries d ON d.id=j.group_id JOIN delivery_assessments a ON a.id=j.assessment_id WHERE j.run_id=? AND j.state='incomplete' AND j.error='Assessor reported blocking context gaps'").all(run) as {snapshot_json:string;result_json:string}[]);
 const evidence=[];let prepared=0,unresolved=0;
 for(const row of rows){const p=JSON.parse(row.snapshot_json) as PullRequestSnapshot,missing=JSON.parse(row.result_json)?.missing_information as string[]|undefined,root=roots.get(p.repo.toLowerCase());if(!root||!missing?.length){unresolved++;continue;}
  const git=(args:string[],limit=131072)=>execFileSync('git',['-C',root,...args],{encoding:'utf8',stdio:['ignore','pipe','ignore'],timeout:5000,maxBuffer:limit});
  try{
   const revision=p.merged_at?p.merge_sha!:p.head_sha,tree=git(['ls-tree','-r','--name-only',revision],4*1024*1024).trim().split('\n');
   const paths=requestedSourcePaths(missing,tree),support=[...(p.supporting_files??[])];
   for(const file of paths){if(support.some(f=>f.path===file)||support.length>=5)continue;const content=git(['show',`${revision}:${file}`]);if(content.includes('\0')||content.length>60000)continue;
    support.push({path:file,revision,content:redactEvidence(content).text,purpose:p.files.some(f=>f.filename===file)?'complete-changed-file':'unchanged-reference'});
   }
   if(support.length===(p.supporting_files?.length??0)){unresolved++;continue;}
   const snapshot={...p,supporting_files:support,synced_at:new Date().toISOString()};if(JSON.stringify(fixedEvidence([snapshot],cfg).messages).length>cfg.assessor.max_context_chars){unresolved++;continue;}
   fs.writeFileSync(path.join(out,'snapshots',p.id.replaceAll(':','-')+'.json'),JSON.stringify({snapshot,work_refs:[],provenance:'Explicitly named missing source from the pinned delivered revision; supporting files are not added delivery scope'}),{mode:0o600});prepared++;evidence.push({id:p.id,revision,paths:support.map(f=>f.path)});
  }catch{unresolved++;}
 }
 fs.writeFileSync(path.join(out,'audit.json'),JSON.stringify({created_at:new Date().toISOString(),run_id:run,prepared,unresolved,evidence},null,2),{mode:0o600});console.log(JSON.stringify({complete:true,prepared,unresolved,directory:out}));
 fs.writeFileSync(path.join(baseDir,'latest-source-context-directory'),out+'\n',{mode:0o600});
}
if(process.argv[1]?.endsWith('prepare-assessment-source-context.ts'))main();
