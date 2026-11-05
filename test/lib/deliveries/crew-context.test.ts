import {describe,it,expect} from 'vitest';import {corroboratedTarget,uniqueIssueTarget,taskFromPath,archivedPRTarget} from '../../../scripts/link-crew-pr-history';import {pr} from './fixtures';
const refs=new Map([['abcdef1',new Set(['one'])],['abcdef2',new Set(['two'])]]),prs=new Map([['one',pr(1,{linked_issues:[{number:7,title:'Task',body:''}]})],['two',pr(2,{linked_issues:[{number:8,title:'Other',body:''}]})]]);
describe('pipeline PR cost evidence',()=>{
 it('reads explicit archived PR references only in their repository namespace',()=>{
  const index=new Map([[JSON.stringify(['repo-a',12]),new Set(['one'])],[JSON.stringify(['repo-b',12]),new Set(['two','three'])]]);
  const row={work_item_id:'task',repo_id:'repo-a',event_type:'ci_passed',payload_json:JSON.stringify({pr_number:12})};
  expect(archivedPRTarget(row,index)).toEqual({work_item_id:'task',delivery_id:'one'});
  expect(archivedPRTarget({...row,repo_id:'repo-b'},index)).toBeNull();
  expect(archivedPRTarget({...row,event_type:'watch_report'},index)).toBeNull();
  expect(archivedPRTarget({...row,event_type:'orphan_pr_detected',payload_json:JSON.stringify({pr_number:12,wi_id:'actual-task'})},index)?.work_item_id).toBe('actual-task');
 });
 it('recovers bounded task paths without attaching oversight or prefix collisions',()=>{
  const tasks=new Set(['task-auto','task-auto-retry']);
  expect(taskFromPath('worktrees/old-repo/task-auto-retry-implementing',tasks)).toBe('task-auto-retry');
  expect(taskFromPath('agents/diagnosis/task-auto',tasks)).toBe('task-auto');
  expect(taskFromPath('agents/captain/task-auto',tasks)).toBeNull();
  expect(taskFromPath('worktrees/app/task-autonomous',tasks)).toBeNull();
 });
 it('requires both an actual commit prefix and matching issue',()=>{expect(corroboratedTarget('abcdef1 Fix behavior','7',refs,prs)).toBe('one');expect(corroboratedTarget('abcdef1 Fix behavior','8',refs,prs)).toBeNull();expect(corroboratedTarget('unknown task','7',refs,prs)).toBeNull();});
 it('links only a unique closing PR in the exact repository namespace',()=>{const index=new Map([[JSON.stringify(['repo-a',7]),new Set(['one'])],[JSON.stringify(['repo-b',7]),new Set(['two','three'])]]);expect(uniqueIssueTarget('repo-a','7',index)).toBe('one');expect(uniqueIssueTarget('repo-b','7',index)).toBeNull();expect(uniqueIssueTarget('unknown','7',index)).toBeNull();});
 it('does not guess across multiple PRs or absent issue evidence',()=>{expect(corroboratedTarget('abcdef1 First\nabcdef2 Second','7',refs,prs)).toBeNull();expect(corroboratedTarget('abcdef1 First',null,refs,prs)).toBeNull();});
});
