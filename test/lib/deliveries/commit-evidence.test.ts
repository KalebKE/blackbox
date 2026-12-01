import {describe,it,expect} from 'vitest';
import {CommitEvidence} from '../../../scripts/link-claude-pr-context';

// A long session launched on a branch whose PR (#1764) merged weeks earlier.
// Claude Code keeps stamping that stale gitBranch on every row, while the work
// itself lands on other PRs through worktrees and background subagents.
const SESSION='04bccd0a-37dd-4dbd-84f0-7250a4a84485',STALE='fix/readiness-status-and-monitor-segments';
const SYNC_RACE='3f9a2c1d8e7b6a5f4e3d2c1b0a9f8e7d6c5b4a39',SIGN_OUT='9c8b7a6f5e4d3c2b1a0f9e8d7c6b5a4f3e2d1c0b';
const urls=new Map([['https://github.com/tracqitechnology/obd2/pull/1919','github:875826121:1919']]);
const shas=new Map<string,Set<string>>();
for(const [sha,id] of [[SYNC_RACE,'github:875826121:1919'],[SIGN_OUT,'github:770011223:1721']] as const)for(let n=7;n<=sha.length;n++){const k=sha.slice(0,n),s=shas.get(k)??new Set<string>();s.add(id);shas.set(k,s);}
const created=new Map([['github:875826121:1919',Date.parse('2026-10-16T16:20:03Z')]]);

let seq=0;
const base=(extra:object)=>({sessionId:SESSION,gitBranch:STALE,cwd:'/Volumes/dev-storage/Developer/Repositories/StudioProjects/OBD2',uuid:`u${++seq}`,timestamp:'2026-10-16T16:00:00Z',...extra});
const request=(id:string,extra:object={})=>base({type:'assistant',message:{id:`msg_${id}`,content:[{type:'text',text:'Working on it.'}]},requestId:`req_${id}`,...extra});
const bash=(callId:string,command:string,extra:object={})=>base({type:'assistant',message:{id:`msg_${callId}`,content:[{type:'tool_use',id:callId,name:'Bash',input:{command}}]},requestId:`req_${callId}`,...extra});
const result=(callId:string,text:string,extra:object={})=>base({type:'user',message:{content:[{type:'tool_result',tool_use_id:callId,content:text}]},...extra});
const launch=(agentId:string,promptId:string)=>base({type:'user',promptId,toolUseResult:{isAsync:true,status:'async_launched',agentId},message:{content:[{type:'tool_result',tool_use_id:`toolu_${agentId}`,content:`Async agent launched successfully.\nagentId: ${agentId}`}]}});
const key=(id:string)=>`claude:msg_${id}:req_${id}`;
// Main-thread turns: only user rows carry promptId; assistant rows that follow inherit it.
const prompt=(promptId:string)=>base({type:'user',promptId,message:{role:'user',content:'Implement the remaining designs.'}});

describe('commit-landed request attribution',()=>{
 it('binds a subagent run to the PR its own commit landed in, not the stale launch branch',()=>{
  const e=new CommitEvidence(urls,shas,created);
  e.consume(launch('a029e5c36bd486030','prompt-1'));
  const sub={agentId:'a029e5c36bd486030',isSidechain:true,promptId:'prompt-1'};
  e.consume(request('sub-read',sub));
  e.consume(bash('toolu_commit',`git -C ../obd2-wt-syncrace commit -m "fix: sync identity test race"`,sub));
  e.consume(result('toolu_commit',`[fix/sync-identity-test-race ${SYNC_RACE.slice(0,7)}] fix: sync identity test race\n 2 files changed, 14 insertions(+), 3 deletions(-)`,sub));
  e.consume(request('sub-after',sub));
  expect(e.target(key('sub-read'))).toBe('github:875826121:1919');
  expect(e.target(key('sub-after'))).toBe('github:875826121:1919');
 });

 it('lets a research subagent and its orchestrating turn inherit the one PR their turn delivered',()=>{
  const e=new CommitEvidence(urls,shas,created);
  e.consume(prompt('prompt-2'));e.consume(request('parent'));
  e.consume(launch('aresearch00000001','prompt-2'));
  e.consume(launch('aimplement0000001','prompt-2'));
  e.consume(request('research',{agentId:'aresearch00000001',isSidechain:true,promptId:'prompt-2'}));
  const impl={agentId:'aimplement0000001',isSidechain:true,promptId:'prompt-2'};
  e.consume(bash('toolu_pr','gh pr create --repo TracqiTechnology/OBD2 --title "fix: sync identity test race" --fill',{...impl,timestamp:'2026-10-16T16:20:00Z'}));
  e.consume(result('toolu_pr','https://github.com/TracqiTechnology/OBD2/pull/1919\n',{...impl,timestamp:'2026-10-16T16:20:04Z'}));
  expect(e.target(key('parent'))).toBe('github:875826121:1919');
  expect(e.target(key('research'))).toBe('github:875826121:1919');
 });

 it('never splits a turn whose subagents landed commits in different PRs',()=>{
  const e=new CommitEvidence(urls,shas,created);
  e.consume(prompt('prompt-3'));e.consume(request('fanout'));
  e.consume(launch('aobd2race00000001','prompt-3'));e.consume(launch('aiossignout000001','prompt-3'));e.consume(launch('aresearch00000002','prompt-3'));
  const race={agentId:'aobd2race00000001',isSidechain:true,promptId:'prompt-3'},ios={agentId:'aiossignout000001',isSidechain:true,promptId:'prompt-3'};
  e.consume(bash('toolu_c1','git commit -am "fix: sync identity test race"',race));e.consume(result('toolu_c1',`[fix/sync-identity-test-race ${SYNC_RACE.slice(0,9)}] fix: sync identity test race`,race));
  e.consume(bash('toolu_c2','git commit -am "fix: iOS sign-out clears local data"',ios));e.consume(result('toolu_c2',`[fix/ios-sign-out-clears-data ${SIGN_OUT.slice(0,7)}] fix: iOS sign-out clears local data`,ios));
  e.consume(request('race',race));e.consume(request('ios',ios));
  e.consume(request('research2',{agentId:'aresearch00000002',isSidechain:true,promptId:'prompt-3'}));
  expect(e.target(key('race'))).toBe('github:875826121:1919');
  expect(e.target(key('ios'))).toBe('github:770011223:1721');
  expect(e.target(key('fanout'))).toBeNull();
  expect(e.target(key('research2'))).toBeNull();
 });

 it('binds a main-thread turn by its own commit even though its assistant rows carry no promptId',()=>{
  const e=new CommitEvidence(urls,shas,created);
  e.consume(prompt('prompt-5'));e.consume(request('plan'));
  e.consume(bash('toolu_main_commit','git commit -m "fix: sync identity test race"'));
  e.consume(result('toolu_main_commit',`[fix/sync-identity-test-race ${SYNC_RACE.slice(0,7)}] fix: sync identity test race`,{promptId:'prompt-5'}));
  e.consume(request('wrap-up'));
  e.consume(prompt('prompt-6'));e.consume(request('next-task'));
  expect(e.target(key('plan'))).toBe('github:875826121:1919');
  expect(e.target(key('wrap-up'))).toBe('github:875826121:1919');
  expect(e.target(key('next-task'))).toBeNull();
 });

 it('ignores commit-shaped text that is not the output of a git commit',()=>{
  const e=new CommitEvidence(urls,shas,created);
  e.consume(prompt('prompt-4'));e.consume(bash('toolu_log','cat docs/CHANGELOG.md'));
  e.consume(result('toolu_log',`[fix/sync-identity-test-race ${SYNC_RACE.slice(0,7)}] fix: sync identity test race`,{promptId:'prompt-4'}));
  e.consume(request('reader'));
  expect(e.target(key('reader'))).toBeNull();
 });
});
