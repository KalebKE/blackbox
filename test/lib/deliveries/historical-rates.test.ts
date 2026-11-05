import {describe,it,expect} from 'vitest';import path from 'node:path';
import {applyCorrections} from '../../../scripts/apply-historical-rate-corrections';
import {withStore,upsertModelRate} from '@/lib/store';import {tmpDir} from '../../helpers/tmp';
describe('reviewed historical price epochs',()=>{
 it('preserves older prices, replays safely, and rolls back conflicting corrections',()=>{
  const temp=tmpDir('historical-rates'),store=path.join(temp.dir,'store.db');
  try{const original={model:'example',effective_date:'2026-01-01',input_per_m:5,output_per_m:30,cache_read_per_m:.5,cache_write_per_m:6.25};
   withStore(db=>upsertModelRate(db,original),store);
   const correction={...original,effective_date:'2026-08-21',input_per_m:4,output_per_m:20};
   expect(applyCorrections([correction],store)).toBe(1);expect(applyCorrections([correction],store)).toBe(0);
   expect(()=>applyCorrections([{...correction,model:'another'},{...correction,input_per_m:9}],store)).toThrow('Conflicting existing rate');
   expect(withStore(db=>db.prepare('SELECT model,input_per_m FROM model_rates ORDER BY effective_date').all(),store)).toEqual([{model:'example',input_per_m:5},{model:'example',input_per_m:4}]);
  }finally{temp.cleanup();}
 });
});
