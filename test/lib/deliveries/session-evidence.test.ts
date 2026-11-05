import {describe,it,expect} from 'vitest';
import {evidenceTargets} from '../../../scripts/link-pr-session-history';
const urls=new Map([['https://github.com/acme/app/pull/1','pr1']]);
const shas=new Map([['abcdef1',new Set(['pr1'])],['abcdef2',new Set(['pr2'])]]);
describe('historical session evidence',()=>{
 it('recognizes explicit API/MCP creation and repository-prefixed CLI calls without treating reads as creation',()=>{
  const output=JSON.stringify({number:1,html_url:'https://github.com/acme/app/pull/1',body:'See https://github.com/acme/app/pull/999'});
  expect([...evidenceTargets(output,'gh api repos/acme/app/pulls --method POST --input body.json',urls,shas)]).toEqual(['pr1']);
  expect(evidenceTargets(output,'gh api repos/acme/app/pulls --method GET',urls,shas).size).toBe(0);
  expect([...evidenceTargets(JSON.stringify({content:[{type:'text',text:output}]}),'{}',urls,shas,'mcp__github__create_pull_request')]).toEqual(['pr1']);
  expect([...evidenceTargets('https://github.com/acme/app/pull/1',JSON.stringify({cmd:'gh --repo acme/app pr create'}),urls,shas)]).toEqual(['pr1']);
 });
 it('rejects creation claims for PRs created outside the observed tool-call interval',()=>{
  const trace={start:'2026-11-01T00:00:00Z',end:'2026-11-01T00:01:00Z',created:new Map([['pr1',Date.parse('2026-10-01T00:00:00Z')]])};
  expect(evidenceTargets('https://github.com/acme/app/pull/1','gh pr create',urls,shas,'exec',trace).size).toBe(0);
 });
 it('only trusts recorded PR creation or commit output',()=>{expect([...evidenceTargets('https://github.com/acme/app/pull/1','gh pr create',urls,shas)]).toEqual(['pr1']);expect([...evidenceTargets('https://github.com/acme/app/pull/1','gh pr view',urls,shas)]).toEqual([]);expect([...evidenceTargets('[feature abcdef1] Implement cache','git commit -m fix',urls,shas)]).toEqual(['pr1']);});
 it('retains multiple PR targets as ambiguous without inventing a split',()=>{expect(evidenceTargets('[feature abcdef1] Fix\n[feature abcdef2] Fix','git commit',urls,shas).size).toBe(2);});
});
