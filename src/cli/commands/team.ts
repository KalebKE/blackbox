import { argValue, hasFlag, printJson } from "../args";
import { importHistory } from "../../lib/connector/history";
import { teamMode } from "../../lib/team/config";
import { teamWorkerTick } from "../../lib/team/worker";
export async function run(argv: string[]) {
  if (argv[0] === "import") {
    const repos = argValue(argv, "--repos")
      ?.split(",")
      .map((r) => r.trim())
      .filter(Boolean);
    if (!repos?.length)
      throw new Error(
        "usage: blackbox team import --repos owner/repo[,owner/repo] [--apply] [--source DB]",
      );
    printJson(
      await importHistory(repos, {
        apply: hasFlag(argv, "--apply"),
        file: argValue(argv, "--source") ?? undefined,
      }),
    );
    return 0;
  }
  if (argv[0] === "worker") {
    if (!teamMode())
      throw new Error("Set BLACKBOX_MODE=team to run the server worker");
    let stop = false;
    process.once("SIGTERM", () => {
      stop = true;
    });
    process.once("SIGINT", () => {
      stop = true;
    });
    let refreshed = 0;
    do {
      try {
        const refresh = Date.now() - refreshed > 120000;
        await teamWorkerTick({ refresh, prices: refresh });
        if (refresh) refreshed = Date.now();
      } catch (e) {
        console.error(e instanceof Error ? e.message : "Team worker failed");
      }
      if (hasFlag(argv, "--once")) break;
      for (let n = 0; n < 5 && !stop; n++)
        await new Promise((r) => setTimeout(r, 1000));
    } while (!stop);
    return 0;
  }
  throw new Error("usage: blackbox team import|worker");
}
