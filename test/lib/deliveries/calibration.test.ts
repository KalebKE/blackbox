import { describe, expect, it } from 'vitest';
import { calibrationPrompt, calibrationSchema } from '../../../scripts/lib/calibration';
import { assessment } from './fixtures';

describe('calibration experiment contracts', () => {
 it('keeps relative points independent of expert-hours and rejects unsupported rungs', () => {
  const sample={...assessment,complexity_points:13,uncertainties:[],work_breakdown:[{concern:'One deliverable',category:'production'}]};
  expect(calibrationSchema.parse(sample).expert_hours.central).toBe(1);
  expect(calibrationSchema.safeParse({...sample,complexity_points:4}).success).toBe(false);
  expect(calibrationSchema.safeParse({...sample,expert_hours:{low:3,central:1,high:2}}).success).toBe(false);
 });
 it('requires and preserves verbatim project guidance without replacing it with the digest', () => {
  expect(() => calibrationPrompt('project-guide')).toThrow('frozen guide');
  expect(calibrationPrompt('project-guide', '8 = an E2E test with repository-specific examples')).toContain('8 = an E2E test with repository-specific examples');
  expect(calibrationPrompt('project-guide', '8 = an E2E test with repository-specific examples')).not.toContain('0.5: trivial');
 });
 it('changes only the intended rubric guidance between paired conditions', () => {
  const base=calibrationPrompt('unanchored'),guide=calibrationPrompt('house-guide'),decomposed=calibrationPrompt('decomposed');
  expect(base).not.toContain('0.5: trivial'); expect(guide).toContain('0.5: trivial');
  expect(guide).not.toContain('Do not add points per file'); expect(decomposed).toContain('Do not add points per file');
  for(const prompt of [base,guide,decomposed]) {
   expect(prompt).toContain('missing_information must contain ONLY gaps');
   expect(prompt).toContain('Scope means production responsibility');
   expect(prompt).not.toContain('"central":1');
  }
 });
});
