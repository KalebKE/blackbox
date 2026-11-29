/** Exact commit and linked-issue corroboration for bounded pipeline work items. */
import fs from 'node:fs';import path from 'node:path';import os from 'node:os';
import {aliasRepoId} from '../src/lib/repo-tags';
import {withStore} from '../src/lib/store';import {withLegacyEventsDb} from '../src/lib/db';import {addLinks,hash} from '../src/lib/deliveries/ledger';import type {PullRequestSnapshot} from '../src/lib/deliveries/types';
import {crewPathSuffix} from '../src/lib/ingest/attribution';
export function taskFromPath(suffix:string|null,workItems:Set<string>):string|null {
 if(!suffix)return null;
 const segment=suffix.match(/^worktrees\/[^/]+\/([^/]+)(?:\/|$)/)?.[1]??suffix.match(/^agents\/diagnosis\/([^/]+)(?:\/|$)/)?.[1];
 if(!segment)return null;
 const matches=[...workItems].filter(id=>segment===id||segment.startsWith(id+'-')).sort((a,b)=>b.length-a.length);
 return matches[0]??null;
}
export function corroboratedTarget(commits:string,issue:string|null,refs:Map<string,Set<string>>,prs:Map<string,PullRequestSnapshot>):string|null{
 const targets=new Set<string>();for(const m of commits.matchAll(/(?:^|\\n|\n)\s*(?:[-*]\s*)?([a-f0-9]{7,40})\b/g))for(const id of refs.get(m[1])??[])targets.add(id);
 if(targets.size!==1)return null;const id=[...targets][0],pr=prs.get(id),number=Number(String(issue??'').match(/\d+$/)?.[0]);
 return pr&&number&&pr.linked_issues.some(i=>i.number===number)?id:null;
}
export function uniqueIssueTarget(repoTag:string,issue:string|null,index:Map<string,Set<string>>):string|null{
 const number=Number(String(issue??'').match(/\d+$/)?.[0]);if(!number)return null;
 const targets=index.get(JSON.stringify([repoTag,number]));return targets?.size===1?[...targets][0]:null;
}
export function archivedPRTarget(row:{work_item_id:string;repo_id:string;event_type:string;payload_json:string},index:Map<string,Set<string>>):{work_item_id:string;delivery_id:string}|null {
 if(!/^(?:orphan_pr_detected|pr_merged|pr_merged_by_reaction|pr_ready_to_merge|pr_closed_by_reaction|ci_passed|ci_failed|ci_fix_dispatched|ci_fix_exhausted)$/.test(row.event_type))return null;
 let payload;try{payload=JSON.parse(row.payload_json);}catch{return null;}
 const wi=row.event_type==='orphan_pr_detected'?payload.wi_id:row.work_item_id;
 const number=payload.pr_number;
 if(typeof wi!=='string'||!Number.isSafeInteger(number)||number<=0)return null;
 const targets=index.get(JSON.stringify([aliasRepoId(row.repo_id),number]));
 return targets?.size===1?{work_item_id:wi,delivery_id:[...targets][0]}:null;
}
function main(){
 const refs=new Map<string,Set<string>>(),prs=new Map<string,PullRequestSnapshot>();function add(sha:string|undefined|null,id:string){if(!sha||!/^[a-f0-9]{7,40}$/.test(sha))return;for(let n=7;n<=sha.length;n++){const key=sha.slice(0,n),set=refs.get(key)??new Set<string>();set.add(id);refs.set(key,set);}}
 withStore(db=>{for(const row of db.prepare('SELECT id,snapshot_json FROM deliveries').all() as {id:string;snapshot_json:string}[]){const pr=JSON.parse(row.snapshot_json) as PullRequestSnapshot;prs.set(pr.id,pr);for(const sha of [pr.head_sha,pr.merge_sha,...pr.commits])add(sha,pr.id);}for(const r of db.prepare("SELECT source_key,delivery_id FROM delivery_links WHERE kind='work-ref'").all() as {source_key:string;delivery_id:string}[])add(r.source_key.split('@').at(-1),r.delivery_id);});
 const rows=withLegacyEventsDb(db=>db.prepare(`SELECT work_item_id,github_issue_id,json_extract(artifacts_json,'$."git-commits"') AS commits FROM work_item_status WHERE json_extract(artifacts_json,'$."git-commits"') IS NOT NULL`).all() as {work_item_id:string;github_issue_id:string|null;commits:string}[]);
 const evidence=rows.flatMap(r=>{const delivery_id=corroboratedTarget(r.commits,r.github_issue_id,refs,prs);return delivery_id?[{work_item_id:r.work_item_id,issue:r.github_issue_id,delivery_id,artifact_sha256:hash(r.commits)}]:[];});
 const dir=path.join(os.homedir(),'.blackbox/backfills');fs.mkdirSync(dir,{recursive:true,mode:0o700});fs.writeFileSync(path.join(dir,'crew-pr-commit-evidence.json'),JSON.stringify({created_at:new Date().toISOString(),method:'unique PR SHA plus exact linked issue',evidence},null,2),{mode:0o600});
 addLinks(evidence.map(r=>({kind:'work-ref',source_key:r.work_item_id,delivery_id:r.delivery_id})));
 const issueIndex=new Map<string,Set<string>>();for(const pr of prs.values()){if(!pr.merged_at||pr.base_branch!==pr.delivery_branch)continue;for(const issue of pr.linked_issues){const key=JSON.stringify([aliasRepoId(pr.repo.split('/').at(-1)!),issue.number]),set=issueIndex.get(key)??new Set<string>();set.add(pr.id);issueIndex.set(key,set);}}
 // Historical status rows outlive the disposable summary. Include failed retries.
 const merged=withLegacyEventsDb(db=>db.prepare("SELECT work_item_id,repo_id,github_issue FROM work_item_summary WHERE repo_id NOT LIKE 'pipeline-probe-%' UNION SELECT work_item_id,repo_id,github_issue_id AS github_issue FROM work_item_status WHERE repo_id NOT LIKE 'pipeline-probe-%'").all() as {work_item_id:string;repo_id:string;github_issue:string|null}[]);
 const numberIndex=new Map<string,Set<string>>();for(const pr of prs.values()){const key=JSON.stringify([aliasRepoId(pr.repo.split('/').at(-1)!),pr.number]),set=numberIndex.get(key)??new Set<string>();set.add(pr.id);numberIndex.set(key,set);}
 const archived=withLegacyEventsDb(db=>db.prepare("SELECT work_item_id,repo_id,event_type,payload_json FROM work_item_events_archive WHERE event_type IN ('orphan_pr_detected','pr_merged','pr_merged_by_reaction','pr_ready_to_merge','pr_closed_by_reaction','ci_passed','ci_failed','ci_fix_dispatched','ci_fix_exhausted') UNION ALL SELECT work_item_id,repo_id,event_type,payload_json FROM work_item_events WHERE event_type IN ('orphan_pr_detected','pr_merged','pr_merged_by_reaction','pr_ready_to_merge','pr_closed_by_reaction','ci_passed','ci_failed','ci_fix_dispatched','ci_fix_exhausted')").all() as {work_item_id:string;repo_id:string;event_type:string;payload_json:string}[]);
 const archiveEvidence=[...new Map(archived.flatMap(r=>{const match=archivedPRTarget(r,numberIndex);return match?[[JSON.stringify(match),match] as const]:[];})).values()];
 fs.writeFileSync(path.join(dir,'crew-pr-archive-evidence.json'),JSON.stringify({created_at:new Date().toISOString(),method:'explicit work-item and PR number in namespaced pipeline PR/CI events; conflicting targets remain unallocated',evidence:archiveEvidence},null,2),{mode:0o600});
 addLinks(archiveEvidence.map(r=>({kind:'work-ref',source_key:r.work_item_id,delivery_id:r.delivery_id})));
 const existing=withStore(db=>{const map=new Map<string,Set<string>>();for(const r of db.prepare("SELECT source_key,delivery_id FROM delivery_links WHERE kind='work-ref'").all() as {source_key:string;delivery_id:string}[]){const ids=map.get(r.source_key)??new Set<string>();ids.add(r.delivery_id);map.set(r.source_key,ids);}return map;});
 const issues=merged.flatMap(w=>{const tag=aliasRepoId(w.repo_id),delivery_id=uniqueIssueTarget(tag,w.github_issue,issueIndex),prior=existing.get(w.work_item_id);return delivery_id&&(!prior||[...prior].every(id=>id===delivery_id))?[{work_item_id:w.work_item_id,repo_tag:tag,issue:w.github_issue,delivery_id}]:[];});
 fs.writeFileSync(path.join(dir,'crew-pr-issue-evidence.json'),JSON.stringify({created_at:new Date().toISOString(),method:'pipeline ticket including retries and unique merged GitHub closing PR in the same repository namespace',evidence:issues},null,2),{mode:0o600});
 addLinks(issues.map(r=>({kind:'work-ref',source_key:r.work_item_id,delivery_id:r.delivery_id})));
 const targets=new Map<string,Set<string>>();for(const r of [...evidence,...issues,...archiveEvidence]){const set=targets.get(r.work_item_id)??new Set<string>();set.add(r.delivery_id);targets.set(r.work_item_id,set);}
 const workItems=new Set(merged.map(w=>w.work_item_id));
 const sessions=withStore(db=>db.prepare(`SELECT DISTINCT source,session_id,cwd FROM usage_events WHERE session_id IS NOT NULL AND cwd IS NOT NULL
  UNION SELECT DISTINCT u.source,e.session_id,e.cwd FROM agent_events e JOIN (SELECT DISTINCT source,session_id,agent FROM usage_events WHERE session_id IS NOT NULL) u
  ON u.session_id=e.session_id AND ((e.provider='codex' AND u.agent='codex') OR (e.provider='claude' AND u.agent='claude-code')) WHERE e.cwd IS NOT NULL`).all() as {source:string;session_id:string;cwd:string}[]);
 const proposed=new Map<string,Set<string>>();
 for(const s of sessions){const wi=taskFromPath(crewPathSuffix(s.cwd),workItems),ids=wi?targets.get(wi):undefined;if(!ids)continue;const key=JSON.stringify([s.source,s.session_id]),set=proposed.get(key)??new Set<string>();for(const id of ids)set.add(id);proposed.set(key,set);}
 const priorSessions=withStore(db=>db.prepare("SELECT source_key,delivery_id FROM delivery_links WHERE kind='session'").all() as {source_key:string;delivery_id:string}[]);
 const sessionEvidence=[...proposed].flatMap(([source_key,ids])=>priorSessions.filter(r=>r.source_key===source_key).every(r=>ids.has(r.delivery_id))?[...ids].map(delivery_id=>({source_key,delivery_id})):[]);
 fs.writeFileSync(path.join(dir,'crew-pr-session-evidence.json'),JSON.stringify({created_at:new Date().toISOString(),method:'exact bounded work-item path and unique ticket/commit PR target',evidence:sessionEvidence},null,2),{mode:0o600});
 addLinks(sessionEvidence.map(r=>({kind:'session',...r})));
 const episodes=withStore(db=>db.prepare('SELECT task_id,episode_id,repo,attributes_json FROM agent_loop_tasks').all() as {task_id:string;episode_id:string;repo:string|null;attributes_json:string}[]);
 const episodeEvidence=episodes.flatMap(e=>{const attrs=JSON.parse(e.attributes_json),wi=typeof attrs.work_item_id==='string'?attrs.work_item_id:e.task_id;const ids=targets.get(wi);if(!ids)return [];return [...ids].map(delivery_id=>({kind:'episode' as const,source_key:JSON.stringify([e.task_id,e.episode_id]),delivery_id}));});
 addLinks(episodeEvidence);
 fs.writeFileSync(path.join(dir,'crew-pr-episode-evidence.json'),JSON.stringify({created_at:new Date().toISOString(),method:'explicit exported work-item identity and pipeline ticket/PR evidence',evidence:episodeEvidence},null,2),{mode:0o600});
 console.log(JSON.stringify({work_items:rows.length,commit_corroborated:evidence.length,ticket_matches:issues.length,archive_links:archiveEvidence.length,ambiguous_tasks:[...targets.values()].filter(s=>s.size>1).length,session_matches:sessionEvidence.length,episode_matches:episodeEvidence.length,PRs:new Set([...evidence,...issues,...archiveEvidence].map(r=>r.delivery_id)).size,unresolved_commit_artifacts:rows.length-evidence.length}));
}
if(process.argv[1]?.endsWith('link-crew-pr-history.ts'))main();
