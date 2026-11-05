import fs from "node:fs";
import { withTeam } from "./db";
import { workerTick } from "../deliveries/worker";
import { resolveTeamUsage } from "./resolve";
import { cachePath, refreshEfficiency } from "../deliveries/efficiency";
import { assessorConfiguration } from "../deliveries/assessor";
import { deliveryConfig } from "../deliveries/config";
import { getOffset, putOffset } from "../store";
import { run as refreshRates } from "../../cli/commands/rates";

export function refreshTeamSummaries() {
  const configs = withTeam(
    (db) =>
      db
        .prepare(
          "SELECT configuration,count(*) n,max(created_at) latest FROM delivery_assessments WHERE status='complete' GROUP BY configuration ORDER BY n DESC,latest DESC",
        )
        .all() as { configuration: string; n: number }[],
  );
  const configured = assessorConfiguration(deliveryConfig());
  const selected =
    configs.find((c) => c.configuration === configured)?.configuration ??
    configs[0]?.configuration;
  for (const c of configs) refreshEfficiency(undefined, c.configuration);
  if (!selected) return refreshEfficiency();
  const snapshot = JSON.parse(fs.readFileSync(cachePath(selected), "utf8"));
  const tmp = cachePath() + "." + process.pid + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(snapshot), { mode: 0o600 });
  fs.renameSync(tmp, cachePath());
  return snapshot;
}
export async function teamWorkerTick(
  options: { refresh?: boolean; prices?: boolean } = {},
) {
  const jobs = await workerTick({ scan: () => {}, maxJobs: 10 });
  if (options.prices) {
    const last = withTeam((db) => getOffset(db, "team-worker", "rates-at"));
    if (!last || Date.now() - Date.parse(last) > 86400000) {
      try {
        await refreshRates(["--apply", "--json"]);
        withTeam((db) =>
          putOffset(db, "team-worker", "rates-at", new Date().toISOString()),
        );
      } catch {
        withTeam((db) => {
          putOffset(
            db,
            "team-worker",
            "rates-error",
            "Pricing refresh failed; existing dated prices retained",
          );
          putOffset(
            db,
            "team-worker",
            "rates-at",
            new Date(Date.now() - 23 * 3600000).toISOString(),
          );
        });
      }
    }
  }
  if (options.refresh) {
    await resolveTeamUsage();
    refreshTeamSummaries();
  }
  return jobs;
}
