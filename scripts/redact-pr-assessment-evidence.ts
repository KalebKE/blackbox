/** Prepare local credential-redacted assessment packets; the original Git/ledger history remains intact. */
import fs from 'node:fs';import path from 'node:path';import os from 'node:os';import crypto from 'node:crypto';
import {withStore} from '../src/lib/store';import {containsCredential,fixedEvidence} from '../src/lib/deliveries/fixed-assessor';import {deliveryConfig} from '../src/lib/deliveries/config';import type {PullRequestSnapshot} from '../src/lib/deliveries/types';
export function redactEvidence(text:string):{text:string;redactions:number} {
 let redactions=0;
 const replace=(pattern:RegExp,label:string)=>{text=text.replace(pattern,()=>{redactions++;return `[REDACTED ${label}]`;});};
 replace(/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g,'PRIVATE KEY');
 if(/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(text))throw new Error('Incomplete private key block requires manual review');
 replace(/\bgithub_pat_[\w]{30,}|\bgh[pousr]_[\w]{30,}/g,'GITHUB CREDENTIAL');
 replace(/\bsk-(?:proj-|or-v1-|ant-)?[\w-]{24,}/g,'API CREDENTIAL');
 replace(/\bAKIA[A-Z0-9]{16}\b/g,'AWS ACCESS KEY');
 text=text.replace(/((?:api[_-]?key|secret_access_key|client_secret|password)["']?\s*[:=]\s*["'])([A-Za-z0-9_+\/=-]{32,})(["'])/gi,(_match,prefix:string,_secret:string,suffix:string)=>{redactions++;return prefix+'[REDACTED CREDENTIAL]'+suffix;});
 if(containsCredential(text))throw new Error('Credential redaction is incomplete');return {text,redactions};
}
function main(){
 const run=process.argv[2];if(!run)throw new Error('Provide existing historical run ID');const cfg=deliveryConfig(),dir=path.join(os.homedir(),'.blackbox/backfills/redacted-pr-assessment-evidence');fs.mkdirSync(path.join(dir,'snapshots'),{recursive:true,mode:0o700});
 const rows=withStore(db=>db.prepare("SELECT d.snapshot_json FROM delivery_backfill_jobs j JOIN deliveries d ON d.id=j.group_id WHERE j.run_id=? AND j.state='incomplete' AND j.error LIKE '%credential material%'").all(run) as {snapshot_json:string}[]);
 const evidence=[];let prepared=0,blocked=0;
 for(const row of rows){const p=JSON.parse(row.snapshot_json) as PullRequestSnapshot;let redactions=0;const redact=(text:string)=>{const r=redactEvidence(text);redactions+=r.redactions;return r.text;};
  try{
   if(containsCredential(p.repo)||p.files.some(f=>containsCredential(f.filename)))throw new Error('Sensitive identifier requires manual review');
   const snapshot={...p,title:redact(p.title),body:redact(p.body),files:p.files.map(f=>({...f,...(f.patch?{patch:redact(f.patch)}:{})})),linked_issues:p.linked_issues.map(i=>({...i,title:redact(i.title),body:redact(i.body)})),synced_at:new Date().toISOString()};
   if(!redactions||containsCredential(JSON.stringify(fixedEvidence([snapshot],cfg).messages)))throw new Error('Remaining sensitive evidence or no actionable redaction');
   fs.writeFileSync(path.join(dir,'snapshots',p.id.replaceAll(':','-')+'.json'),JSON.stringify({snapshot,work_refs:[],provenance:'Original pinned PR with credential values redacted locally; code lines and assertions retained'}),{mode:0o600});
   evidence.push({id:p.id,redactions,original_snapshot_sha256:crypto.createHash('sha256').update(row.snapshot_json).digest('hex')});prepared++;
  }catch{blocked++;}
 }
 fs.writeFileSync(path.join(dir,'audit.json'),JSON.stringify({created_at:new Date().toISOString(),run_id:run,prepared,blocked,evidence},null,2),{mode:0o600});console.log(JSON.stringify({complete:true,prepared,blocked,directory:dir}));
}
if(process.argv[1]?.endsWith('redact-pr-assessment-evidence.ts'))main();
