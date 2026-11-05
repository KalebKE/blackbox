import {describe,it,expect} from 'vitest';
import {contextURL,requestBranchURL,resolveContexts,type ContextNode} from '../../../scripts/link-claude-pr-context';
import {pr} from './fixtures';
const node=(contexts:string[]|null|undefined,parents:string[]=[],sources:string[]=[]):ContextNode=>({contexts:contexts===undefined?undefined:contexts===null?null:new Set(contexts),parents:new Set(parents),sources:new Set(sources)});
describe('native request PR context',()=>{
 it('matches each billed message against a unique repository branch and rejects later usage',()=>{
  const p=pr(),prs=new Map([[p.id,p]]),index=new Map([[JSON.stringify(['acme/app','fix/cache']),new Set([p.id])]]);
  const row={type:'assistant',gitBranch:'fix/cache',timestamp:'2026-10-31T00:00:00Z'};
  expect(requestBranchURL(row,'acme/app',index,prs)).toBe(p.url);
  expect(requestBranchURL({...row,timestamp:'2026-11-02T00:00:00Z'},'acme/app',index,prs)).toBeNull();
  expect(requestBranchURL(row,'other/app',index,prs)).toBeNull();
  expect(requestBranchURL({...row,type:'user'},'acme/app',index,prs)).toBeNull();
 });
 it('accepts only structured PR metadata and preserves context clearing',()=>{expect(contextURL({type:'user',prUrl:'https://github.com/acme/app/pull/1'})).toBeUndefined();expect(contextURL({type:'pr-link',prUrl:null})).toBeNull();expect(contextURL({type:'pr-link',prUrl:'https://github.com/acme/app/pull/1'})).toBe('https://github.com/acme/app/pull/1');});
 it('inherits the delegated task origin across parent UUIDs, never a later PR',()=>{const r=resolveContexts(new Map([['origin',node(['PR1'])],['later',node(['PR2'])],['task',node(undefined,['later'],['origin'])],['child',node(undefined,['task'])]]));expect([...r.get('child')!]).toEqual(['PR1']);});
 it('does not inherit across an explicit clear or invent a split for conflicts',()=>{const r=resolveContexts(new Map([['origin',node(['PR1'])],['clear',node(null,['origin'])],['child',node(undefined,['clear'])],['conflict',node(['PR1','PR2'])],['cycle',node(undefined,['cycle'])]]));expect(r.get('child')?.size).toBe(0);expect(r.get('conflict')?.size).toBe(2);expect(r.get('cycle')?.size).toBe(0);});
});
