import {describe,it,expect} from 'vitest';import {sizingUncertainties} from '@/lib/deliveries/fixed-assessor';import {assessment} from './fixtures';
const sized={...assessment,complexity_points:3 as const,uncertainties:[],work_breakdown:[{concern:'Feature',category:'production' as const}]};
describe('sizing versus verification evidence',()=>{
 it('preserves the model size and effort while classifying missing runtime results as uncertainty',()=>{
  const n=sizingUncertainties({...sized,missing_information:['Actual runtime test results and build success confirmation','Actual battery impact test results']});
  expect(n.assessment.missing_information).toEqual([]);expect(n.assessment.uncertainties).toHaveLength(2);expect(n.assessment.expert_hours).toEqual(sized.expert_hours);expect(n.assessment.complexity_points).toBe(3);
 });
 it('does not waive absent requirements, source implementations or ambiguous gaps',()=>{
  const missing=['Missing acceptance criteria','Source implementation of the test harness','Dependencies and constraints are unknown'];
  expect(sizingUncertainties({...sized,missing_information:missing}).assessment.missing_information).toEqual(missing);
 });
 it('leaves genuine source gaps blocking when verification uncertainty is also present',()=>{
  const n=sizingUncertainties({...sized,missing_information:['CI results','Missing source for the changed API contract']});
  expect(n.assessment.missing_information).toEqual(['Missing source for the changed API contract']);expect(n.assessment.uncertainties).toEqual(['CI results']);
 });
});
