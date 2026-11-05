import fs from "node:fs";
import { argValue, hasFlag, printJson } from "../args";
import { withStore } from "../../lib/store";
import { ASSESSOR_PROVIDERS, deliveryConfig } from "../../lib/deliveries/config";
import { deliveryDashboard } from "../../lib/deliveries/economics";
import { syncRepository } from "../../lib/deliveries/github";
import { addLink, groupMembers, rebuildDeliveries, setGroup } from "../../lib/deliveries/ledger";
import { correctAssessment, queueAssessment } from "../../lib/deliveries/assessor";
import { retryFailedJob, workerTick } from "../../lib/deliveries/worker";

export async function run(argv: string[]): Promise<number> {
  const [command = "status"] = argv, cfg = deliveryConfig();
  if (command === "providers") { printJson(ASSESSOR_PROVIDERS); return 0; }
  if (command === "status") { printJson(deliveryDashboard({ cfg })); return 0; }
  if (command === "sync") {
    const repo = argValue(argv, "--repo"), since = argValue(argv, "--since") ?? undefined;
    if (since && Number.isNaN(Date.parse(since))) throw new Error("--since must be an ISO date");
    const result = [];
    for (const r of repo ? [repo] : cfg.repos) result.push({ repo: r, synced: (await syncRepository(r, { cfg, since: since ? new Date(since).toISOString() : undefined })).length });
    printJson({ repositories: result }); return 0;
  }
  if (command === "assess") {
    const id = argValue(argv, "--id"), backfill = hasFlag(argv, "--backfill");
    if (!id && !backfill) throw new Error("use --id WORK_ITEM or --backfill --limit N");
    const limit = Number(argValue(argv, "--limit") ?? 20);
    if (!Number.isInteger(limit) || limit < 1 || limit > 10000) throw new Error("--limit must be 1..10000");
    const groups = withStore(groupMembers);
    const ids = id ? [id] : [...groups].filter(([, ps]) => ps.every(p => p.state === "closed"))
      .sort((a, b) => Math.max(...b[1].map(p => Date.parse(p.closed_at ?? p.updated_at))) - Math.max(...a[1].map(p => Date.parse(p.closed_at ?? p.updated_at)))).slice(0, limit).map(([key]) => key);
    if (hasFlag(argv, "--dry-run")) { printJson({ candidates: ids }); return 0; }
    printJson({ queued: ids.filter(key => queueAssessment(key, { cfg, force: hasFlag(argv, "--force") })) }); return 0;
  }
  if (command === "worker") {
    if (hasFlag(argv, "--once")) { const result = await workerTick({ cfg, scan: hasFlag(argv, "--no-scan") ? () => {} : undefined }); printJson(result); return result.jobs.some(j => j.error) ? 1 : 0; }
    let stop = false;
    const stopping = () => { stop = true; };
    process.on("SIGINT", stopping); process.on("SIGTERM", stopping);
    while (!stop) {
      const result = await workerTick({ cfg: deliveryConfig(), maxJobs: 1, scan: hasFlag(argv, "--no-scan") ? () => {} : undefined });
      if (result.processed) printJson(result);
      if (!stop) await new Promise(resolve => setTimeout(resolve, 5000));
    }
    return 0;
  }
  if (command === "group") {
    setGroup({ group_id: argValue(argv, "--id"), delivery_ids: argValue(argv, "--members")?.split(",") });
    printJson({ ok: true }); return 0;
  }
  if (command === "link") {
    const kind = argValue(argv, "--kind"), source = argValue(argv, "--source"), session = argValue(argv, "--session"), task = argValue(argv, "--task"), episode = argValue(argv, "--episode");
    const key = kind === "usage-event" ? argValue(argv,"--event") : kind === "session" && source && session ? JSON.stringify([source, session]) : kind === "episode" && task && episode ? JSON.stringify([task, episode]) : null;
    printJson({ link: addLink({ kind, source_key: key, delivery_id: argValue(argv, "--pr") }) }); return 0;
  }
  if (command === "correct") {
    const file = argValue(argv, "--file"), id = argValue(argv, "--id"), reason = argValue(argv, "--reason");
    if (!file || !id || !reason) throw new Error("correct requires --id ASSESSMENT --file JSON --reason TEXT");
    printJson({ id: correctAssessment(id, JSON.parse(fs.readFileSync(file, "utf8")), reason) }); return 0;
  }
  if (command === "rebuild") { printJson({ deliveries: rebuildDeliveries() }); return 0; }
  if (command === "retry") { retryFailedJob(argValue(argv, "--id") ?? ""); printJson({ ok: true }); return 0; }
  throw new Error("usage: blackbox deliveries status|sync|assess|worker|group|link|correct|rebuild|retry [--json]");
}
