import {describe,it,expect} from 'vitest';
import {githubRepo,branchTarget,parentThread,type Thread} from '../../../scripts/link-codex-pr-history';
import {pr} from './fixtures';
describe('Codex historical branch evidence',()=>{
 it('normalizes GitHub origins without preserving credentials',()=>{
  expect(githubRepo('https://user:secret@github.com/Acme/App.git')).toBe('acme/app');
  expect(githubRepo('git@github.com:Acme/App.git')).toBe('acme/app');
  expect(githubRepo('https://github.com.evil.test/acme/app')).toBeNull();
 });
 it('requires a unique namespaced branch and a session ending before closure',()=>{
  const p=pr(),index=new Map([[JSON.stringify(['acme/app','fix/cache']),new Set([p.id])]]),prs=new Map([[p.id,p]]);
  const t:Thread={id:'session',source:'cli',git_branch:'fix/cache',git_origin_url:'git@github.com:acme/app.git',created_at:Date.parse('2026-10-30')/1000,updated_at:Date.parse('2026-10-31')/1000};
  expect(branchTarget(t,index,prs)).toBe(p.id);
  expect(branchTarget({...t,git_origin_url:'git@github.com:other/app.git'},index,prs)).toBeNull();
  expect(branchTarget({...t,updated_at:Date.parse('2026-11-02')/1000},index,prs)).toBeNull();
  index.set(JSON.stringify(['acme/app','fix/cache']),new Set([p.id,'other-pr']));
  expect(branchTarget(t,index,prs)).toBeNull();
  expect(branchTarget({...t,git_branch:'main'},index,prs)).toBeNull();
 });
 it('uses only explicit spawned-thread ancestry',()=>{
  expect(parentThread(JSON.stringify({subagent:{thread_spawn:{parent_thread_id:'parent'}}}))).toBe('parent');
  expect(parentThread('cli')).toBeNull();
 });
});
