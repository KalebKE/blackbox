/**
 * Re-derive all tags from stored facts + current session_tags/rules.yaml.
 *
 *   npm run retag
 */

import { retag } from "../src/lib/retag";

const result = retag();
console.log(
  `retag done: ${result.events_reresolved} events re-resolved, ${result.events_kept} kept (no cwd), ${result.work_units_retagged} work units retagged`,
);
