/**
 * Link desktop Skeleton Crew workflow sessions to the PRs their runs delivered
 * (src/lib/deliveries/workflow-links.ts). Reads the desktop events.db
 * read-only. Dry run by default; --apply writes the links. Safe to repeat.
 */
import { applyWorkflowSessionLinks, planWorkflowSessionLinks } from '../src/lib/deliveries/workflow-links';

function main(): void {
  const apply = process.argv.includes('--apply');
  const plan = planWorkflowSessionLinks();
  const written = apply ? applyWorkflowSessionLinks(plan) : 0;
  console.log(JSON.stringify({ complete: true, applied: apply, written, ...plan.summary }));
}

if (process.argv[1]?.endsWith('link-workflow-pr-history.ts')) {
  try { main(); } catch (e) { console.error(e instanceof Error ? e.message : 'Workflow PR attribution failed'); process.exitCode = 1; }
}
