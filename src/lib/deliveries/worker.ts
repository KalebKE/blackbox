import { getOffset, putOffset, withStore } from "../store";
import { runAll } from "../ingest";
import { assessGroup, assessmentHash, assessorConfiguration, queueAssessment } from "./assessor";
import { deliveryConfig, type DeliveryConfig } from "./config";
import { allowedRepo, GitHubClient, syncRepository } from "./github";
import { checkSurvival } from "./survival";
import { claimJob, enqueue, finishJob, groupMembers, saveSnapshot, type Job } from "./ledger";
import type { PullRequestSnapshot } from "./types";

export async function workerTick(opts: { cfg?: DeliveryConfig; storePath?: string; client?: GitHubClient; scan?: () => unknown; maxJobs?: number; survival?: typeof checkSurvival } = {}) {
  const cfg = opts.cfg ?? deliveryConfig(), client = opts.client ?? new GitHubClient(cfg.github_token, fetch, cfg.github_accounts);
  const now = new Date().toISOString();
  const enabledAt = withStore(db => {
    putOffset(db, "delivery-worker", "heartbeat", now);
    let enabled = getOffset(db, "delivery-worker", "assessor-enabled-at");
    if (cfg.assessor.enabled && !enabled) { enabled = now; putOffset(db, "delivery-worker", "assessor-enabled-at", now); }
    if (!cfg.assessor.enabled && enabled) putOffset(db, "delivery-worker", "assessor-enabled-at", "");
    const pending = db.prepare("SELECT 1 FROM delivery_jobs WHERE kind='github-sync' AND state IN ('queued','running') AND json_extract(payload_json,'$.repo')=? LIMIT 1");
    const day = Math.floor(Date.now() / 86_400_000);
    for (const repo of cfg.repos) {
      if (!pending.get(repo)) enqueue(db, `poll:${repo}:${Math.floor(Date.now() / (cfg.poll_seconds * 1000))}`, "github-sync", { repo });
      // Survival once a day, from git: see ./survival.ts.
      enqueue(db, `survival:${repo}:${day}`, "survival-check", { repo });
    }
    return enabled;
  }, opts.storePath);
  const lastScan = withStore(db => getOffset(db, "delivery-worker", "scan"), opts.storePath);
  if (!lastScan || Date.now() - Date.parse(lastScan) > 120000) {
    (opts.scan ?? (() => runAll({ storePath: opts.storePath })))();
    withStore(db => putOffset(db, "delivery-worker", "scan", new Date().toISOString()), opts.storePath);
  }
  const completed: { id: string; error: string | null }[] = [];
  function autoAssess(prs: PullRequestSnapshot[]): void {
    if (!cfg.assessor.enabled || !enabledAt) return;
    const groups = withStore(groupMembers, opts.storePath);
    for (const [id, members] of groups) {
      if (members.every(p => p.state === "closed") && members.some(p => prs.some(s => s.id === p.id)) &&
          members.some(p => p.closed_at && p.closed_at >= enabledAt)) queueAssessment(id, { cfg, storePath: opts.storePath });
    }
  }
  for (let n = 0; n < (opts.maxJobs ?? 20); n++) {
    const job = claimJob(opts.storePath);
    if (!job) break;
    let error: string | null = null;
    const renew = setInterval(() => {
      withStore(db => {
        db.prepare("UPDATE delivery_jobs SET lease_until=? WHERE id=? AND lease_token=? AND state='running'")
          .run(new Date(Date.now() + 30 * 60000).toISOString(), job.id, job.lease_token);
        putOffset(db, "delivery-worker", "heartbeat", new Date().toISOString());
      }, opts.storePath);
    }, 30000);
    try {
      const p = JSON.parse(job.payload_json);
      if (job.kind === "github-sync") {
        const prs = await syncRepository(p.repo, { cfg, client, since: p.since, storePath: opts.storePath });
        autoAssess(prs);
        withStore(db => putOffset(db, "delivery-github-error", p.repo, ""), opts.storePath);
      } else if (job.kind === "survival-check") {
        if (!allowedRepo(p.repo, cfg)) throw new Error("repository is no longer enabled");
        await (opts.survival ?? checkSurvival)(p.repo, { cfg, client, storePath: opts.storePath });
      } else if (job.kind === "github-pr") {
        if (!allowedRepo(p.repo, cfg)) throw new Error("repository is no longer enabled");
        const pr = await client.snapshot(p.repo, p.number, cfg);
        saveSnapshot(pr, opts.storePath);
        if (pr.sync_errors?.length) throw new Error(`PR metadata saved; evidence sync incomplete: ${pr.sync_errors.join("; ")}`);
        autoAssess([pr]);
      } else if (job.kind === "assess") {
        const members = withStore(db => groupMembers(db).get(p.group_id), opts.storePath);
        if (!members) throw new Error("assessment work item no longer exists");
        const exists = !p.force && withStore(db => db.prepare(`SELECT 1 FROM delivery_assessments
          WHERE group_id=? AND input_hash=? AND configuration=? AND status='complete' LIMIT 1`)
          .get(p.group_id, assessmentHash(members), assessorConfiguration(cfg)), opts.storePath);
        if (!exists) await assessGroup(p.group_id, { cfg, client, storePath: opts.storePath });
      } else throw new Error("unsupported delivery job");
    } catch (e) {
      error = e instanceof Error ? e.message.slice(0, 300) : "delivery job failed";
      if (job.kind.startsWith("github")) {
        const p = JSON.parse(job.payload_json);
        withStore(db => putOffset(db, "delivery-github-error", p.repo, error!), opts.storePath);
      }
    } finally { clearInterval(renew); }
    finishJob(job, error, opts.storePath);
    completed.push({ id: job.id, error });
  }
  withStore(db => putOffset(db, "delivery-worker", "heartbeat", new Date().toISOString()), opts.storePath);
  return { processed: completed.length, jobs: completed };
}

export function retryFailedJob(id: string, storePath?: string): void {
  withStore(db => {
    const job = db.prepare("SELECT * FROM delivery_jobs WHERE id=? AND state='failed'").get(id) as Job | undefined;
    if (!job) throw new Error("unknown failed job");
    db.prepare("UPDATE delivery_jobs SET state='queued',attempts=0,error=NULL,available_at=? WHERE id=?").run(new Date().toISOString(), id);
  }, storePath);
}
