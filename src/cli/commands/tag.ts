import fs from "node:fs";
import path from "node:path";
import { paths } from "../../lib/config";
import { argValue } from "../args";

/**
 * Register tags for an agent session (file drop) — TS twin of the POSIX
 * `scripts/blackbox-tag` hook helper.
 *
 *   blackbox tag --source claude --session "$SESSION_ID" tag1 [tag2…]
 */
const NAME = /^[a-zA-Z0-9._-]+$/;

export async function run(argv: string[]): Promise<number> {
  const source = argValue(argv, "--source");
  const session = argValue(argv, "--session");
  const tags = argv.filter(
    (a, i) => !a.startsWith("--") && argv[i - 1] !== "--source" && argv[i - 1] !== "--session",
  );

  if (!source || !session || tags.length === 0) {
    console.error("usage: blackbox tag --source <source> --session <id> tag1 [tag2 ...]");
    return 1;
  }
  for (const v of [source, session, ...tags]) {
    if (!NAME.test(v)) {
      console.error(`invalid value ${JSON.stringify(v)} — allowed: [a-zA-Z0-9._-]`);
      return 1;
    }
  }

  const file = paths.sessionTags();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(
    file,
    JSON.stringify({ source, session_id: session, tags, ts: new Date().toISOString() }) + "\n",
  );
  console.log(`registered ${tags.length} tag(s) for ${source}/${session} → ${file}`);
  return 0;
}
