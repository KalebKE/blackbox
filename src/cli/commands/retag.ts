import { retag } from "../../lib/retag";

/** Re-derive all tags from stored facts + current session_tags/rules. */
export async function run(): Promise<number> {
  const result = retag();
  console.log(
    `retag done: ${result.events_reresolved} events re-resolved, ${result.events_kept} kept (no cwd), ${result.work_units_retagged} work units retagged`,
  );
  return 0;
}
