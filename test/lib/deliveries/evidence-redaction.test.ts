import {describe,it,expect} from 'vitest';import {redactEvidence} from '../../../scripts/redact-pr-assessment-evidence';import {containsCredential,assessFixed} from '@/lib/deliveries/fixed-assessor';import {cfg,pr} from './fixtures';
describe('local assessment credential redaction',()=>{
 it('retains code and assertion lines while withholding only credential values',()=>{
  const token='ghp_'+'x'.repeat(36),text=`+const key = "${token}";\n+expect(key).toBeDefined();`;
  const r=redactEvidence(text);expect(r.redactions).toBe(1);expect(r.text).toContain('+expect(key).toBeDefined();');expect(r.text).not.toContain(token);expect(containsCredential(r.text)).toBe(false);
 });
 it('removes complete private keys and refuses a truncated private key',()=>{
  expect(redactEvidence('-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----').text).toBe('[REDACTED PRIVATE KEY]');
  expect(()=>redactEvidence('-----BEGIN PRIVATE KEY-----\ntruncated')).toThrow('Incomplete private key');
 });
 it('keeps the outgoing guard active for credentials in linked issue titles and file names',async()=>{
  let calls=0;const secret='github_pat_'+'x'.repeat(40);const p=pr(1,{linked_issues:[{number:7,title:secret,body:'Task'}]});
  const result=await assessFixed([p],{...cfg,assessor:{...cfg.assessor,rubric_mode:'project-guide-v1'}},async()=>{calls++;return Response.json({});});
  expect(calls).toBe(0);expect(result.error).toContain('credential material');
 });
});
