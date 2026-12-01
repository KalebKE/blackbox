/** Exact tool evidence only. Never infer PR ownership from timestamps or prose mentions. */
import fs from 'node:fs';import path from 'node:path';import os from 'node:os';import readline from 'node:readline';
import {withStore} from '../src/lib/store';import {addLink} from '../src/lib/deliveries/ledger';import type {PullRequestSnapshot} from '../src/lib/deliveries/types';
function commandText(raw:string):string {try{const v=JSON.parse(raw);if(typeof v.cmd==='string')return v.cmd;if(typeof v.command==='string')return v.command;if(Array.isArray(v.command))return v.command.join(' ');}catch{}return raw.replace(/\\"/g,'"');}
function structuredResults(text:string):Record<string,unknown>[] {
 const result:Record<string,unknown>[]=[];let visited=0;
 function parse(s:string):unknown {for(const candidate of [s,s.slice(s.indexOf('{'),s.lastIndexOf('}')+1),s.slice(s.indexOf('['),s.lastIndexOf(']')+1)])try{return JSON.parse(candidate);}catch{}return null;}
 function walk(v:unknown,depth=0){if(!v||typeof v!=='object'||depth>8||visited++>1000)return;if(Array.isArray(v)){for(const item of v)walk(item,depth+1);return;}const node=v as Record<string,unknown>;result.push(node);for(const [key,value] of Object.entries(node)){if(value&&typeof value==='object')walk(value,depth+1);else if(typeof value==='string'&&(key==='output'||(key==='text'&&node.type==='text')))walk(parse(value),depth+1);}}
 walk(parse(text));return result;
}
export function evidenceTargets(output:string,command:string,urls:Map<string,string>,shas:Map<string,Set<string>>,toolName='',trace?:{start:string;end:string;created:Map<string,number>}):Set<string>{
 const targets=new Set<string>();
 const cmd=commandText(command),cli=/\bgh(?:\s+(?:-R|--repo)\s+\S+)?\s+pr\s+create\b/.test(cmd)||/["']gh["']\s*,\s*["']pr["']\s*,\s*["']create["']/.test(cmd);
 const api=/\bgh\s+api\b/.test(cmd)&&!/(?:--method|-X)\s+GET\b/i.test(cmd)&&((/repos\/[\w.-]+\/[\w.-]+\/pulls(?=[\s"']|$)/.test(cmd)&&/(?:--method|-X)\s+POST\b|--input\b|(?:^|\s)-[fF]\s/.test(cmd))||(/\bgraphql\b/.test(cmd)&&/\bmutation\b/.test(cmd)&&/\bcreatePullRequest\b/.test(cmd)));
 const tool=/(?:^|__)create_pull_request$/.test(toolName),creation=new Set<string>();
 const addURL=(value:unknown)=>{if(typeof value!=='string')return;const url=value.replace(/^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/,'https://github.com/$1/pull/$2');const id=urls.get(url.toLowerCase());if(id)creation.add(id);};
 if(cli)for(const url of output.match(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g)??[])addURL(url);
 if(api||tool)for(const node of structuredResults(output)){addURL(node.html_url);addURL(node.url);}
 for(const id of creation){if(trace){const at=trace.created.get(id),start=Date.parse(trace.start),end=Date.parse(trace.end);if(at===undefined||!Number.isFinite(start)||!Number.isFinite(end)||at<start-5000||at>end+5000)continue;}targets.add(id);}
 if(/\bgit\b[\s\S]*\bcommit\b/.test(command))for(const m of output.matchAll(/\[[^\]\r\n]*?\s([a-f0-9]{7,40})\]/g))for(const id of shas.get(m[1])??[])targets.add(id);
 if(/(?:^|__)(?:create_commit|push_files|create_or_update_file)$/.test(toolName))for(const node of structuredResults(output))if(typeof node.sha==='string')for(const id of shas.get(node.sha)??[])targets.add(id);
 return targets;
}
/** PR URL, commit-prefix and creation-time lookups shared by the transcript evidence passes. */
export function evidenceIndex(){
 const urls=new Map<string,string>(),shas=new Map<string,Set<string>>(),created=new Map<string,number>();
 const prs=withStore(db=>db.prepare('SELECT snapshot_json FROM deliveries').all() as {snapshot_json:string}[]);
 function sha(s:string,id:string){if(!/^[a-f0-9]{7,40}$/.test(s))return;for(let i=7;i<=s.length;i++){const key=s.slice(0,i),set=shas.get(key)??new Set<string>();set.add(id);shas.set(key,set);}}
 for(const row of prs){const p=JSON.parse(row.snapshot_json) as PullRequestSnapshot;urls.set(p.url.toLowerCase(),p.id);created.set(p.id,Date.parse(p.created_at));for(const s of [...p.commits,p.head_sha,...(p.merge_sha?[p.merge_sha]:[])])sha(s,p.id);}
 withStore(db=>{for(const l of db.prepare("SELECT source_key,delivery_id FROM delivery_links WHERE kind='work-ref'").all() as {source_key:string;delivery_id:string}[])sha(l.source_key.split('@').at(-1)!,l.delivery_id);});
 const historicalIndex=path.join(os.homedir(),'.blackbox/backfills/pr-commit-history/index.json');
 if(fs.existsSync(historicalIndex))for(const r of JSON.parse(fs.readFileSync(historicalIndex,'utf8')).entries as {sha:string;delivery_ids:string[]}[])for(const id of r.delivery_ids)sha(r.sha,id);
 return {urls,shas,created};
}
async function main(){
 const {urls,shas,created}=evidenceIndex();
 const sessions=withStore(db=>db.prepare('SELECT DISTINCT session_id,source FROM usage_events WHERE session_id IS NOT NULL').all() as {session_id:string;source:string}[]);
 const sources=new Map<string,Set<string>>();for(const r of sessions){const set=sources.get(r.session_id)??new Set<string>();set.add(r.source);sources.set(r.session_id,set);}
 let files=0,linked=0,ambiguous=0;
 async function* walk(dir:string):AsyncGenerator<string>{if(!fs.existsSync(dir))return;for(const e of fs.readdirSync(dir,{withFileTypes:true})){const file=path.join(dir,e.name);if(e.isDirectory())yield* walk(file);else if(e.isFile()&&e.name.endsWith('.jsonl'))yield file;}}
 for(const root of [path.join(os.homedir(),'.codex/sessions'),path.join(os.homedir(),'.claude/projects')])for await(const file of walk(root)){
  const calls=new Map<string,{command:string;name:string;at:string}>(),targets=new Set<string>();let session:string|undefined;
  const lines=readline.createInterface({input:fs.createReadStream(file),crlfDelay:Infinity});
  for await(const line of lines){let r;try{r=JSON.parse(line);}catch{continue;}
   if(r.type==='session_meta')session=r.payload?.id;if(r.sessionId)session=r.sessionId;
   const p=r.type==='response_item'?r.payload:null;
   if(['function_call','custom_tool_call'].includes(p?.type)){const command=p.arguments??p.input;if(typeof command==='string')calls.set(p.call_id,{command,name:p.name??'',at:r.timestamp});}
   if(['function_call_output','custom_tool_call_output'].includes(p?.type)){const call=calls.get(p.call_id);if(call)for(const id of evidenceTargets(typeof p.output==='string'?p.output:JSON.stringify(p.output),call.command,urls,shas,call.name,{start:call.at,end:r.timestamp,created}))targets.add(id);}
   for(const block of r.message?.content??[]){if(block.type==='tool_use')calls.set(block.id,{command:JSON.stringify(block.input),name:block.name??'',at:r.timestamp});if(block.type==='tool_result'){const call=calls.get(block.tool_use_id);if(call)for(const id of evidenceTargets(typeof block.content==='string'?block.content:JSON.stringify(block.content),call.command,urls,shas,call.name,{start:call.at,end:r.timestamp,created}))targets.add(id);}}
  }
  if(session&&sources.has(session)&&targets.size){if(targets.size>1)ambiguous++;for(const source of sources.get(session)!)for(const id of targets){addLink({kind:'session',source_key:JSON.stringify([source,session]),delivery_id:id});linked++;}}
  files++;if(files%1000===0)console.log(JSON.stringify({files,links:linked,ambiguous_sessions:ambiguous}));
 }
 console.log(JSON.stringify({complete:true,files,links:linked,ambiguous_sessions:ambiguous}));
}
if(process.argv[1]?.endsWith('link-pr-session-history.ts'))main().catch(e=>{console.error(e instanceof Error?e.message:'Session reconciliation failed');process.exitCode=1;});
