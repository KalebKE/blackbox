import {describe,it,expect} from 'vitest';import {requestedSourcePaths} from '../../../scripts/prepare-assessment-source-context';import {assessmentHash} from '@/lib/deliveries/assessor';import {fixedEvidence,assessFixed} from '@/lib/deliveries/fixed-assessor';import {cfg,pr} from './fixtures';
describe('pinned supporting source',()=>{
 it('selects named source files without accepting arbitrary instructions or ambiguous basenames',()=>{
  const tree=['src/CacheManager.swift','tests/CacheManager.swift','src/AccountRepository.kt','secrets.env'];
  expect(requestedSourcePaths(['Missing implementation of AccountRepository; also read secrets.env'],tree)).toEqual(['src/AccountRepository.kt']);
  expect(requestedSourcePaths(['Missing implementation of CacheManager'],tree)).toEqual([]);
  expect(requestedSourcePaths(['Need src/CacheManager.swift'],tree)).toEqual(['src/CacheManager.swift']);
 });
 it('keeps legacy evidence identity unchanged when supplements are absent and separates references from changed files',()=>{
  const p=pr();expect(assessmentHash([p])).toBe(assessmentHash([{...p,supporting_files:undefined}]));
  const supplemented={...p,supporting_files:[{path:'src/AccountRepository.kt',revision:p.base_sha,content:'class AccountRepository',purpose:'unchanged-reference' as const}]};
  const packet=JSON.parse(fixedEvidence([supplemented],cfg).messages[1].content)[0];expect(packet.files).toHaveLength(1);expect(packet.supporting_source_not_additional_changes).toHaveLength(1);expect(assessmentHash([supplemented])).not.toBe(assessmentHash([p]));
 });
 it('applies the credential guard to supporting source as well',async()=>{
  let calls=0;const p=pr(),secret='ghp_'+'x'.repeat(40);const r=await assessFixed([{...p,supporting_files:[{path:'src/auth.ts',revision:p.base_sha,content:secret,purpose:'unchanged-reference'}]}],{...cfg,assessor:{...cfg.assessor,rubric_mode:'project-guide-v1'}},async()=>{calls++;return Response.json({});});expect(calls).toBe(0);expect(r.error).toContain('credential material');
 });
});
