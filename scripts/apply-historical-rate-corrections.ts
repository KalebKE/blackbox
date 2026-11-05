/** Apply the reviewed, source-cited reference-price epochs without rewriting existing rows. */
import fs from 'node:fs';import path from 'node:path';import os from 'node:os';
import {withStore,upsertModelRate,type ModelRate} from '../src/lib/store';
export function applyCorrections(rates:ModelRate[],storePath?:string):number {
 return withStore(db=>db.transaction(()=>{let inserted=0;for(const rate of rates){
  const prior=db.prepare('SELECT * FROM model_rates WHERE model=? AND effective_date=?').get(rate.model,rate.effective_date) as ModelRate|undefined;
  if(prior){for(const key of ['input_per_m','output_per_m','cache_read_per_m','cache_write_per_m','cache_write_1h_per_m'] as const)if((prior[key]??null)!==(rate[key]??null))throw new Error(`Conflicting existing rate epoch for ${rate.model}; inspect before changing history`);continue;}
  upsertModelRate(db,rate);inserted++;
 }return inserted;}).immediate(),storePath);
}
function main(){
 const data=JSON.parse(fs.readFileSync(path.join(process.cwd(),'data/historical-rate-corrections-2026-11-04.json'),'utf8')) as {verified_at:string;basis:string;sources:string[];rates:ModelRate[]};
 const dir=path.join(os.homedir(),'.blackbox/backups');fs.mkdirSync(dir,{recursive:true,mode:0o700});
 withStore(db=>fs.writeFileSync(path.join(dir,`rates-before-history-corrections-${Date.now()}.json`),JSON.stringify(db.prepare('SELECT * FROM model_rates').all()),{mode:0o600}));
 const source=`official ${data.sources.join(' ')} verified ${data.verified_at}; ${data.basis}`;
 console.log(JSON.stringify({inserted:applyCorrections(data.rates.map(r=>({...r,source:r.source?`${r.source} verified ${data.verified_at}; ${data.basis}`:source}))),basis:data.basis,sources:data.sources}));
}
if(process.argv[1]?.endsWith('apply-historical-rate-corrections.ts'))main();
