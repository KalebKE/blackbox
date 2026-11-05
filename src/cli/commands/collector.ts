import { manageService } from "../../lib/connector/services";
import { collectorTick } from "../../lib/connector/collect";
import {
  collectorStatus,
  setState,
  withConnector,
} from "../../lib/connector/state";
import { hasFlag, printJson } from "../args";
export async function run(argv: string[]) {
  const action = argv[0] ?? "status";
  if (action === "status") {
    const errors = withConnector((db) =>
      db
        .prepare("SELECT id,error FROM outbox WHERE state='rejected' LIMIT 20")
        .all(),
    );
    printJson({ ...collectorStatus(), errors });
    return 0;
  }
  if (action === "install" || action === "uninstall") {
    printJson(manageService(action, hasFlag(argv, "--dry-run")));
    return 0;
  }
  if (action === "retry") {
    withConnector((db) =>
      db
        .prepare(
          "UPDATE outbox SET state='pending',error=NULL WHERE state='rejected'",
        )
        .run(),
    );
    return 0;
  }
  if (action !== "run")
    throw new Error(
      "usage: blackbox collector install|run|status|retry|uninstall",
    );
  let stop = false;
  process.once("SIGTERM", () => {
    stop = true;
  });
  process.once("SIGINT", () => {
    stop = true;
  });
  let failures = 0;
  do {
    try {
      const status = await collectorTick();
      failures = 0;
      if (hasFlag(argv, "--once")) {
        printJson(status);
        return 0;
      }
    } catch (e) {
      const error = e instanceof Error ? e.message : "Collection failed";
      setState("error", error);
      console.error(error);
      failures++;
      if (hasFlag(argv, "--once")) return 1;
    }
    const delay = failures
      ? Math.min(300000, 5000 * 2 ** Math.min(failures, 6))
      : 30000;
    const until = Date.now() + delay * (0.8 + Math.random() * 0.4);
    while (!stop && Date.now() < until)
      await new Promise((r) => setTimeout(r, 1000));
  } while (!stop);
  return 0;
}
