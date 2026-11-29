/** Refresh exact local PR attribution after GitHub collection. Safe to repeat. */
import { spawn } from "node:child_process";
import { deliveryConfig } from "../src/lib/deliveries/config";
import { getOffset, putOffset, withStore } from "../src/lib/store";

async function main() {
  const cfg = deliveryConfig(false);
  if (!cfg.repos.length) return;
  const started = new Date().toISOString();
  const previous = withStore(db => getOffset(db, "native-pr-links", "last_scan_at"));
  // Replay a week of complete turns so a PR closing after its coding session
  // can acquire its exact links. Branch and Claude context passes cover history.
  const from = previous
    ? new Date(Date.parse(previous) - 7 * 86400000).toISOString().slice(0, 10)
    : cfg.sync_since?.slice(0, 10) ?? new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
  for (const args of [
    ["scripts/link-codex-pr-history.ts"],
    ["scripts/link-codex-turn-history.ts", "--from", from, "--apply"],
    ["scripts/link-claude-pr-context.ts"],
    ["scripts/link-git-branch-history.ts", "--apply"],
    // Desktop Skeleton Crew runs name their own PR and sessions.
    ["scripts/link-workflow-pr-history.ts", "--apply"],
  ]) {
    const code = await new Promise<number | null>((resolve, reject) => {
      const child = spawn(process.execPath, ["--import", "tsx", ...args], { stdio: "inherit" });
      const stop = () => child.kill("SIGTERM");
      process.once("SIGTERM", stop);
      child.once("error", reject);
      child.once("exit", code => { process.off("SIGTERM", stop); resolve(code); });
    });
    if (code !== 0) throw new Error(`Native PR attribution failed: ${args[0]}`);
  }
  withStore(db => putOffset(db, "native-pr-links", "last_scan_at", started));
  console.log(JSON.stringify({ complete: true, started_at: started, completed_at: new Date().toISOString() }));
}

main().catch(error => { console.error(error instanceof Error ? error.message : "Native PR attribution failed"); process.exitCode = 1; });
