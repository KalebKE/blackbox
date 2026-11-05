/** Resumable read-only GitHub collection. Import separately into the existing bounded run. */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import {GitHubClient} from '../src/lib/deliveries/github';
import {deliveryConfig} from '../src/lib/deliveries/config';
import type {PullRequestSnapshot} from '../src/lib/deliveries/types';
async function main(){
 const source=process.argv[2],out=process.argv[3];if(!source||!out)throw new Error('usage: prepare-failed-pr-history ORIGINAL_HISTORY OUTPUT_DIRECTORY');
 fs.mkdirSync(path.join(out,'snapshots'),{recursive:true,mode:0o700});
 const windows=new Map<string,{from:string;to:string}>();
 for(const file of fs.readdirSync(path.join(source,'snapshots'))){const {snapshot:p}=JSON.parse(fs.readFileSync(path.join(source,'snapshots',file),'utf8')) as {snapshot:PullRequestSnapshot};if(!p.merged_at)continue;const w=windows.get(p.repo)??{from:p.merged_at,to:p.merged_at};w.from=w.from<p.merged_at?w.from:p.merged_at;w.to=w.to>p.merged_at?w.to:p.merged_at;windows.set(p.repo,w);}
 let collected=0;
 for(const [repo,w] of windows){
  const token=execFileSync('gh',['auth','token',...(repo.startsWith('KalebKE/')?['--user','KalebKE']:[])],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();const client=new GitHubClient(token),cfg=deliveryConfig();let page=1;
  const cursorFile=path.join(out,repo.replace('/','-')+'-cursor.json');if(fs.existsSync(cursorFile))page=JSON.parse(fs.readFileSync(cursorFile,'utf8')).page;
  for(;;page++){
   const rows=await client.get<{number:number;updated_at:string;closed_at:string;merged_at:string|null}[]>(`/repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`);
   for(const row of rows){if(row.merged_at||row.closed_at<w.from||row.closed_at>w.to)continue;const file=path.join(out,'snapshots',repo.replace('/','-')+'-'+row.number+'.json');if(fs.existsSync(file))continue;
    const snapshot=await client.snapshot(repo,row.number,cfg);if(snapshot.files.some(f=>f.status!=='binary'&&!f.patch)){snapshot.context_complete=false;snapshot.sync_errors=[...(snapshot.sync_errors??[]),'Incomplete failed PR patch'];}
    fs.writeFileSync(file,JSON.stringify({snapshot,work_refs:[],provenance:'GitHub closed-unmerged PR, original per-repository historical window'}),{mode:0o600});collected++;
   }
   fs.writeFileSync(cursorFile,JSON.stringify({page:page+1,window:w}),{mode:0o600});
   console.log(JSON.stringify({repo,page,collected}));
   if(rows.length<100||rows.some(r=>r.updated_at<w.from))break;
  }
 }
 console.log(JSON.stringify({complete:true,collected,out,home:os.homedir()}));
}
main().catch(e=>{console.error(e instanceof Error?e.message:'Failed PR collection failed');process.exitCode=1;});
