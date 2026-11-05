/** Collect failure history, import under the existing ceiling, then reconcile exact sessions. */
import {spawn} from 'node:child_process';import path from 'node:path';
const [original,failed,runId]=process.argv.slice(2);
if(!original||!failed||!runId)throw new Error('reconcile-pr-history ORIGINAL_DIRECTORY FAILED_DIRECTORY EXISTING_RUN_ID');
function run(args:string[]){return new Promise<number>((resolve,reject)=>{const p=spawn(process.execPath,[path.join(process.cwd(),'node_modules/tsx/dist/cli.mjs'),...args],{stdio:'inherit'});p.on('error',reject);p.on('exit',code=>resolve(code??1));});}
async function main(){const collection=await run(['scripts/prepare-failed-pr-history.ts',original,failed]);
 if(collection)console.error('Collection incomplete; importing available evidence. Re-run to resume checkpoints.');
 for(const args of [['src/cli/index.ts','history','import','--dir',failed,'--run-id',runId,'--include-failed','--json'],['scripts/prepare-pr-commit-history.ts'],['scripts/link-pr-session-history.ts'],['scripts/link-crew-pr-history.ts'],['scripts/link-codex-pr-history.ts'],['scripts/link-claude-pr-context.ts'],['scripts/recover-crew-usage-history.ts'],['scripts/link-git-branch-history.ts','--apply'],['scripts/link-codex-turn-history.ts','--apply'],['scripts/reconcile-crew-cost-mirrors.ts'],['src/cli/index.ts','efficiency','refresh']])if(await run(args))throw new Error('Reconciliation step failed; see preceding status');
 process.exitCode=collection;
}
main().catch(e=>{console.error(e instanceof Error?e.message:'Reconciliation failed');process.exitCode=1;});
