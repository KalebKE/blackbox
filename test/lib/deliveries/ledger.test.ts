import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tmpDir } from "../../helpers/tmp";
import { ensureSchema, insertUsageEvents, withStore } from "@/lib/store";
import { addLink, claimJob, enqueue, finishJob, groupMembers, rebuildDeliveries, receiveWebhook, recordVerification, saveSnapshot, setGroup, snapshots } from "@/lib/deliveries/ledger";
import { pr, evidence } from "./fixtures";

let temp: ReturnType<typeof tmpDir>, store: string;
beforeEach(() => { temp = tmpDir("delivery-ledger"); store = path.join(temp.dir, "store.db"); vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-10T12:00:00Z")); });
afterEach(() => { vi.useRealTimers(); temp.cleanup(); });

describe("delivery ledger", () => {
  it("preserves historical usage and is idempotent across schema initialization", () => {
    withStore(db => { insertUsageEvents(db, [{ dedup_key: "history", cost_usd_reported: 12 }]); ensureSchema(db); ensureSchema(db); expect(db.prepare("SELECT COUNT(*) AS n FROM usage_events").get()).toEqual({ n: 1 }); }, store);
  });
  it("deduplicates webhooks atomically with their jobs and rejects immutable ID collisions", () => {
    const job = [{ kind: "github-pr", payload: { number: 1 } }];
    expect(receiveWebhook("one", "pull_request", { merged: true }, job, store)).toBe(true);
    expect(receiveWebhook("one", "pull_request", { merged: true }, job, store)).toBe(false);
    expect(() => receiveWebhook("one", "pull_request", { merged: false }, job, store)).toThrow("collision");
    withStore(db => { expect(db.prepare("SELECT COUNT(*) AS n FROM delivery_jobs").get()).toEqual({ n: 1 }); expect(() => db.exec("DELETE FROM delivery_events")).toThrow("immutable"); }, store);
  });
  it("does not regress a PR on out-of-order snapshots and rebuilds deterministically", () => {
    saveSnapshot(pr(), store);
    saveSnapshot(pr(1, { state: "open", merged_at: null, updated_at: "2026-10-31T00:00:00Z" }), store);
    saveSnapshot(pr(2, { head_sha: "d".repeat(40), merge_sha: "e".repeat(40) }), store);
    setGroup({ group_id: "group:feature", delivery_ids: [pr().id, pr(2).id] }, store);
    addLink({ kind: "session", source_key: '["cli","s"]', delivery_id: pr().id }, store);
    const before = withStore(db => [...groupMembers(db)], store);
    expect(rebuildDeliveries(store)).toBe(2);
    expect(withStore(db => [...groupMembers(db)], store)).toEqual(before);
    expect(withStore(snapshots, store)[0].state).toBe("closed");
  });
  it("prevents membership in overlapping work groups and unknown links", () => {
    for (let i = 1; i <= 3; i++) saveSnapshot(pr(i), store);
    setGroup({ group_id: "group:first", delivery_ids: [pr().id, pr(2).id] }, store);
    expect(() => setGroup({ group_id: "group:second", delivery_ids: [pr(2).id, pr(3).id] }, store)).toThrow("another group");
    expect(() => addLink({ kind: "session", source_key: "x", delivery_id: "absent" }, store)).toThrow("unknown delivery");
  });
  it("keeps known regressions through partial syncs and projection rebuilds", () => {
    const regression = "https://github.com/acme/app/issues/9";
    saveSnapshot(pr(1, { regression_refs: [regression] }), store);
    saveSnapshot(pr(1, { synced_at: "2026-11-11T00:00:00Z", audit_complete: false, sync_errors: ["timeline unavailable"] }), store);
    expect(withStore(snapshots, store)[0].regression_refs).toEqual([regression]);
    rebuildDeliveries(store);
    expect(withStore(snapshots, store)[0].regression_refs).toEqual([regression]);
  });
  it("records a re-poll of an unchanged PR as a sync time, not another full snapshot", () => {
    const big = pr(626, { state: "closed", merged_at: null, merge_sha: null, files: [{ filename: "src/huge.ts", status: "modified", additions: 9000, deletions: 0, patch: "+x\n".repeat(9000) }] });
    saveSnapshot(big, store);
    saveSnapshot({ ...big, synced_at: "2026-12-02T20:07:53.602Z" }, store);
    saveSnapshot({ ...big, synced_at: "2026-12-02T20:12:25.420Z" }, store);
    withStore(db => expect(db.prepare("SELECT COUNT(*) AS n FROM delivery_events WHERE kind='snapshot'").get()).toEqual({ n: 1 }), store);
    expect(withStore(snapshots, store)[0].synced_at).toBe("2026-12-02T20:12:25.420Z");
    saveSnapshot({ ...big, synced_at: "2026-12-02T21:00:00.000Z", title: "Renamed after close" }, store);
    withStore(db => expect(db.prepare("SELECT COUNT(*) AS n FROM delivery_events WHERE kind='snapshot'").get()).toEqual({ n: 2 }), store);
    expect(withStore(snapshots, store)[0].title).toBe("Renamed after close");
  });
  it("retains immutable evidence and rejects future attestations", () => {
    saveSnapshot(pr(), store); recordVerification(evidence(), store); recordVerification(evidence(), store);
    expect(() => recordVerification(evidence(pr(), { ci: "fail" }), store)).toThrow("collision");
    expect(() => recordVerification(evidence(pr(), { occurred_at: "2027-01-01T00:00:00Z" }), store)).toThrow("future");
    withStore(db => expect(() => db.exec("UPDATE delivery_evidence SET revision='x'")).toThrow("immutable"), store);
  });
  it("leases jobs once, recovers a crashed lease, and ignores the old owner's completion", () => {
    withStore(db => enqueue(db, "job", "assess", {}), store);
    const first = claimJob(store)!; expect(first.attempts).toBe(1); expect(claimJob(store)).toBeNull();
    vi.setSystemTime(new Date("2026-11-10T12:31:00Z"));
    const second = claimJob(store)!; expect(second.attempts).toBe(2);
    finishJob(first, null, store);
    withStore(db => expect(db.prepare("SELECT state FROM delivery_jobs").get()).toEqual({ state: "running" }), store);
    finishJob(second, "temporary", store); expect(claimJob(store)).toBeNull();
    vi.setSystemTime(new Date("2026-11-10T13:00:00Z"));
    const third = claimJob(store)!; finishJob(third, "permanent", store);
    withStore(db => expect(db.prepare("SELECT state FROM delivery_jobs").get()).toEqual({ state: "failed" }), store);
  });
  it("keeps observed survival when a merged PR is snapshotted again", () => {
    saveSnapshot(pr(1, { audit_complete: true, regression_refs: ["https://github.com/acme/app/commit/r"], survival_observed_through: "2026-11-08T00:00:00.000Z" }), store);
    // A later GitHub sync (a comment bumps updated_at) carries no survival of its own.
    saveSnapshot(pr(1, { updated_at: "2026-11-09T00:00:00.000Z", synced_at: "2026-11-10T12:00:00.000Z", audit_complete: false, regression_refs: [] }), store);
    expect(withStore(snapshots, store)[0]).toMatchObject({
      updated_at: "2026-11-09T00:00:00.000Z", audit_complete: true,
      survival_observed_through: "2026-11-08T00:00:00.000Z", regression_refs: ["https://github.com/acme/app/commit/r"],
    });
  });
});
