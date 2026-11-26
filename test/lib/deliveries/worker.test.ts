import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tmpDir } from "../../helpers/tmp";
import { putOffset, withStore } from "@/lib/store";
import { GitHubClient } from "@/lib/deliveries/github";
import { enqueue } from "@/lib/deliveries/ledger";
import { workerTick } from "@/lib/deliveries/worker";
import { cfg, pr } from "./fixtures";

let temp: ReturnType<typeof tmpDir>, store: string;
beforeEach(() => { temp = tmpDir("delivery-worker"); store = path.join(temp.dir, "store.db"); vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-10T12:00:00Z")); });
afterEach(() => { vi.useRealTimers(); temp.cleanup(); });
describe("background delivery worker", () => {
  it("does not automatically assess historical backfill, but queues newly closed work", async () => {
    const client = new GitHubClient(undefined, async () => { throw new Error("unexpected HTTP"); });
    vi.spyOn(client, "snapshot").mockResolvedValue(pr());
    withStore(db => enqueue(db, "first", "github-pr", { repo: "acme/app", number: 1 }), store);
    const scan = vi.fn();
    await workerTick({ cfg, client, storePath: store, maxJobs: 1, scan });
    expect(scan).toHaveBeenCalledOnce();
    withStore(db => expect(db.prepare("SELECT COUNT(*) AS n FROM delivery_jobs WHERE kind='assess'").get()).toEqual({ n: 0 }), store);
    vi.setSystemTime(new Date("2026-11-11T12:00:00Z"));
    vi.mocked(client.snapshot).mockResolvedValue(pr(2, { updated_at: "2026-11-11T10:00:00Z", closed_at: "2026-11-11T10:00:00Z", merged_at: "2026-11-11T10:00:00Z" }));
    withStore(db => {
      db.prepare("UPDATE delivery_jobs SET state='done' WHERE kind IN ('github-sync','survival-check')").run();
      enqueue(db, "live", "github-pr", { repo: "acme/app", number: 2 }, "2026-11-11T11:00:00Z");
    }, store);
    await workerTick({ cfg, client, storePath: store, maxJobs: 1, scan });
    withStore(db => expect(db.prepare("SELECT COUNT(*) AS n FROM delivery_jobs WHERE kind='assess'").get()).toEqual({ n: 1 }), store);
  });
  it("records failures and leaves retries durable without blocking collection forever", async () => {
    const client = new GitHubClient(undefined, async () => new Response("rate limited", { status: 429 }));
    withStore(db => putOffset(db, "delivery-worker", "scan", new Date().toISOString()), store);
    const result = await workerTick({ cfg, client, storePath: store, maxJobs: 1, scan: () => {} });
    expect(result.jobs[0].error).toContain("429");
    withStore(db => expect(db.prepare("SELECT state,attempts FROM delivery_jobs").get()).toEqual({ state: "queued", attempts: 1 }), store);
  });
  it("does not accumulate duplicate repository polls while a sync is pending", async () => {
    const scan = () => {};
    await workerTick({ cfg, storePath: store, maxJobs: 0, scan });
    vi.setSystemTime(new Date("2026-11-10T12:10:00Z"));
    await workerTick({ cfg, storePath: store, maxJobs: 0, scan });
    withStore(db => {
      expect(db.prepare("SELECT COUNT(*) AS n FROM delivery_jobs WHERE kind='github-sync'").get()).toEqual({ n: 1 });
      db.prepare("UPDATE delivery_jobs SET state='done'").run();
    }, store);
    await workerTick({ cfg, storePath: store, maxJobs: 0, scan });
    withStore(db => expect(db.prepare("SELECT COUNT(*) AS n FROM delivery_jobs WHERE kind='github-sync'").get()).toEqual({ n: 2 }), store);
  });
  it("queues one survival check per repository per day", async () => {
    const scan = () => {};
    const count = () => withStore(db => (db.prepare("SELECT COUNT(*) AS n FROM delivery_jobs WHERE kind='survival-check'").get() as { n: number }).n, store);
    await workerTick({ cfg, storePath: store, maxJobs: 0, scan });
    vi.setSystemTime(new Date("2026-11-10T23:59:00Z"));
    await workerTick({ cfg, storePath: store, maxJobs: 0, scan });
    expect(count()).toBe(1);
    withStore(db => db.prepare("UPDATE delivery_jobs SET state='done'").run(), store);
    vi.setSystemTime(new Date("2026-11-11T00:01:00Z"));
    await workerTick({ cfg, storePath: store, maxJobs: 0, scan });
    expect(count()).toBe(2);
  });
  it("runs a survival check job through the git pass", async () => {
    const survival = vi.fn().mockResolvedValue({ checked: 0 });
    withStore(db => {
      putOffset(db, "delivery-worker", "scan", new Date().toISOString());
      enqueue(db, "survival-now", "survival-check", { repo: "acme/app" }, "2026-11-10T11:00:00Z");
    }, store);
    const client = new GitHubClient(undefined, async () => Response.json([]));
    vi.spyOn(client, "snapshot").mockResolvedValue(pr());
    await workerTick({ cfg, client, storePath: store, maxJobs: 5, scan: () => {}, survival });
    expect(survival).toHaveBeenCalledWith("acme/app", expect.objectContaining({ storePath: store }));
  });
});
