import {describe,it,expect} from 'vitest';import {branchIntervals,intervalTarget,publishedHeadTarget} from '../../../scripts/link-git-branch-history';import {pr} from './fixtures';
const sha=(n:number)=>n.toString(16).padStart(40,'0');
const line=(old:number,next:number,second:number,message:string)=>`${sha(old)} ${sha(next)} Actor <actor@example.test> ${1700000000+second} +0000\t${message}`;
const time=(second:number)=>(1700000000+second)*1000;
describe('observed Git branch request context',()=>{
 it('recovers renamed branches only from a unique published terminal head in the same repository',()=>{
  const p=pr(),i={branch:'local-cleanup-name',from:Date.parse(p.created_at),to:Date.parse(p.closed_at!),shas:[p.head_sha]},prs=new Map([[p.id,p]]);
  expect(publishedHeadTarget(i,p.repo.toLowerCase(),prs)).toBe(p.id);
  expect(publishedHeadTarget({...i,branch:'main'},p.repo.toLowerCase(),prs)).toBeNull();
  expect(publishedHeadTarget(i,'other/repo',prs)).toBeNull();
  expect(publishedHeadTarget({...i,shas:[p.head_sha,'f'.repeat(40)]},p.repo.toLowerCase(),prs)).toBeNull();
  expect(publishedHeadTarget(i,p.repo.toLowerCase(),new Map([[p.id,p],[pr(2).id,pr(2)]]))).toBeNull();
 });
 it('uses explicit checkout intervals and retains commit witnesses',()=>{
  const logs=[line(1,2,0,'checkout: moving from main to fix/a'),line(2,3,10,'commit: fix'),line(3,4,20,'checkout: moving from fix/a to fix/b')].join('\n');
  const intervals=branchIntervals(logs,'fix/b',time(30));
  expect(intervals).toEqual([{branch:'fix/a',from:time(0),to:time(20),shas:[sha(2),sha(3)]},{branch:'fix/b',from:time(20),to:time(30),shas:[sha(4)]}]);
 });
 it('does not bridge missing reflog entries or detached rebase activity',()=>{
  const gap=[line(1,2,0,'checkout: moving from main to fix/a'),line(2,3,10,'commit: one'),line(8,9,20,'commit: missing checkout')].join('\n');
  expect(branchIntervals(gap,'fix/a',time(40))[0].to).toBe(time(10));
  const rebase=[line(1,2,0,'checkout: moving from main to fix/a'),line(2,3,10,'rebase (start): checkout main'),line(3,4,20,'rebase (finish): returning to refs/heads/fix/a')].join('\n');
  expect(branchIntervals(rebase,'fix/a',time(30)).map(i=>[i.from,i.to])).toEqual([[time(0),time(10)],[time(20),time(30)]]);
 });
 it('requires zero-SHA creation to infer an initial unchanged worktree branch',()=>{
  expect(branchIntervals([line(0,1,0,''),line(1,2,10,'commit: first')].join('\n'),'fix/a',time(20))).toHaveLength(1);
  expect(branchIntervals(line(1,2,10,'commit: old fragment'),'fix/a',time(20))).toEqual([]);
 });
 it('leaves overlapping conflicting contexts and checkout boundary seconds unassigned',()=>{
  const intervals=[{id:'one',from:time(0),to:time(20)},{id:'two',from:time(10),to:time(30)}];
  expect(intervalTarget(intervals,time(5))).toBe('one');expect(intervalTarget(intervals,time(15))).toBeNull();expect(intervalTarget(intervals,time(0)+500)).toBeNull();
 });
});
