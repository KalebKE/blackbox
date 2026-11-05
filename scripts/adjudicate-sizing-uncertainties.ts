/** Append auditable corrections for outputs that violate the existing missing-evidence rubric. */
import crypto from 'node:crypto';import {withStore} from '../src/lib/store';import {sizingUncertainties} from '../src/lib/deliveries/fixed-assessor';import {calibrationSchema} from '../src/lib/deliveries/calibration';import {assessorConfiguration} from '../src/lib/deliveries/assessor';import {deliveryConfig} from '../src/lib/deliveries/config';
function main(){
 const run=process.argv[2];if(!run)throw new Error('Provide existing historical run ID');const configuration=assessorConfiguration(deliveryConfig());
 const rows=withStore(db=>db.prepare("SELECT j.id job_id,a.* FROM delivery_backfill_jobs j JOIN delivery_assessments a ON a.id=j.assessment_id WHERE j.run_id=? AND j.state='incomplete' AND a.error='Assessor reported blocking context gaps' AND a.configuration=?").all(run,configuration) as {job_id:string;id:string;group_id:string;input_hash:string;configuration:string;result_json:string}[]);
 let corrected=0,remaining=0;
 for(const row of rows){const parsed=calibrationSchema.safeParse(JSON.parse(row.result_json));if(!parsed.success){remaining++;continue;}const n=sizingUncertainties(parsed.data);
  if(n.assessment.missing_information.length||!n.moved.length){remaining++;continue;}
  withStore(db=>db.transaction(()=>{const id=crypto.randomUUID(),now=new Date().toISOString();
   const current=db.prepare("SELECT 1 FROM delivery_backfill_jobs WHERE id=? AND state='incomplete' AND assessment_id=?").get(row.job_id,row.id);if(!current)return;
   db.prepare('INSERT INTO delivery_assessments VALUES (?,?,?,?,?,?,?,?,?,?)').run(id,row.group_id,row.input_hash,row.configuration,now,'complete',JSON.stringify(n.assessment),0,JSON.stringify({source:'rubric-adjudication',supersedes:row.id,rule:'verification-uncertainty-v1',moved_to_uncertainties:n.moved,backfill_run_id:run,requests:0,valuation:'no additional API spend'}),null);
   db.prepare("UPDATE delivery_backfill_jobs SET state='complete',assessment_id=?,error=NULL,updated_at=? WHERE id=?").run(id,now,row.job_id);corrected++;
  }).immediate());
 }
 console.log(JSON.stringify({complete:true,corrected,still_blocking:remaining,API_calls:0}));
}
if(process.argv[1]?.endsWith('adjudicate-sizing-uncertainties.ts'))main();
