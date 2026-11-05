import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  collectorStatus,
  flushOutbox,
  queueRecord,
  state,
  setState,
  withConnector,
  writeConnection,
} from "@/lib/connector/state";
import {
  collectChanges,
  exportUsage,
  installJournal,
  linkContext,
  parseRemote,
} from "@/lib/connector/collect";
import { historyRecords } from "@/lib/connector/history";
import { serviceDefinition } from "@/lib/connector/services";
import { withStore, insertUsageEvents, upsertModelRate } from "@/lib/store";
import { saveSnapshot, addLink } from "@/lib/deliveries/ledger";
import type { PullRequestSnapshot } from "@/lib/deliveries/types";
let dir: string;
const repo = { id: "10", name: "acme/app" },
  manifest = { repos: [repo], role: "admin" };
const usage = {
  ts: "2026-11-01T12:00:00Z",
  source: "claude",
  model: "claude-test",
  session_id: "local-session",
  dedup_key: "native-request",
  input_tokens: 100,
  output_tokens: 50,
  cache_read_tokens: 100,
  cache_write_tokens: 50,
  cache_write_1h_tokens: 40,
  requested_effort: "high",
  project: "acme/app",
  cwd: "/private/home/project",
  raw_ref: "/private/home/project",
};
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "blackbox-connector-"));
  vi.stubEnv("BLACKBOX_STORE_DB", path.join(dir, "db.sqlite"));
  vi.stubEnv("BLACKBOX_CONNECTOR_DIR", path.join(dir, "connector"));
  vi.stubEnv("BLACKBOX_MODE", "standalone");
  setState("manifest", JSON.stringify(manifest));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});
describe("connector durability", () => {
  it("does not implicitly upload history predating connection", async () => {
    writeConnection({
      server: "https://blackbox.test",
      token: "test-token",
      device_id: "device",
      connected_at: "2026-11-02T00:00:00Z",
    });
    installJournal();
    withStore((db) => insertUsageEvents(db, [usage]));
    await collectChanges(manifest);
    expect(collectorStatus().pending).toBe(0);
    expect(collectorStatus().unresolved).toBe(0);
  });
  it("archives a previous connection's outbox before switching team", () => {
    writeConnection({
      server: "https://first.test",
      token: "first",
      device_id: "a",
      connected_at: "2026-01-01T00:00:00Z",
    });
    queueRecord(exportUsage(usage, repo));
    writeConnection({
      server: "https://second.test",
      token: "second",
      device_id: "b",
      connected_at: "2026-01-01T00:00:00Z",
    });
    expect(collectorStatus().pending).toBe(0);
    expect(
      fs
        .readdirSync(path.join(dir, "connector"))
        .some((f) => f.startsWith("outbox-retired-")),
    ).toBe(true);
  });

  it("replays after a lost acknowledgment without deleting the queued record", async () => {
    queueRecord(exportUsage(usage, repo));
    await expect(
      flushOutbox(async () => {
        throw new Error("offline");
      }),
    ).rejects.toThrow("offline");
    expect(collectorStatus().pending).toBe(1);
    let seen: unknown;
    await flushOutbox(async (v) => {
      seen = v;
      return {
        results: (v as { records: { id: string }[] }).records.map((r) => ({
          id: r.id,
          status: "duplicate",
        })),
      };
    });
    expect(seen).toBeTruthy();
    expect(collectorStatus().pending).toBe(0);
  });
  it("does not acknowledge absent or unknown result IDs; quarantines explicit rejections", async () => {
    queueRecord(exportUsage(usage, repo));
    await flushOutbox(async () => ({
      results: [{ id: "unknown", status: "accepted" }],
    }));
    expect(collectorStatus().pending).toBe(1);
    await flushOutbox(async (v) => ({
      results: (v as { records: { id: string }[] }).records.map((r) => ({
        id: r.id,
        status: "rejected",
        error: "rate conflict",
      })),
    }));
    expect(collectorStatus().rejected).toBe(1);
  });
  it("exports only approved metadata while retaining exact token categories", () => {
    const record = exportUsage(usage, repo);
    expect(JSON.stringify(record)).not.toContain("/private");
    expect(record.payload.cache_write_1h_tokens).toBe(40);
    expect(record.payload.requested_effort).toBe("high");
    expect(record.payload.session_id).not.toBe(usage.session_id);
  });
  it("journals later usage updates and ignores unchanged rescans", async () => {
    installJournal();
    withStore((db) => insertUsageEvents(db, [usage]));
    await collectChanges(manifest);
    expect(collectorStatus().pending).toBe(1);
    const cursor = state("cursor");
    withStore((db) => insertUsageEvents(db, [usage]));
    await collectChanges(manifest);
    expect(state("cursor")).toBe(cursor);
    withStore((db) => insertUsageEvents(db, [{ ...usage, output_tokens: 80 }]));
    await collectChanges(manifest);
    expect(collectorStatus().pending).toBe(2);
    expect(Number(state("cursor"))).toBeGreaterThan(Number(cursor));
  });
  it("keeps unresolved repository records and recovers them after a task link", async () => {
    installJournal();
    withStore((db) =>
      insertUsageEvents(db, [{ ...usage, project: null, cwd: null }]),
    );
    await collectChanges(manifest);
    expect(collectorStatus().unresolved).toBe(1);
    linkContext({
      source: "claude",
      session: "local-session",
      repo: "acme/app",
      pr: 3,
    });
    await collectChanges(manifest);
    expect(collectorStatus().unresolved).toBe(0);
    expect(collectorStatus().pending).toBe(2);
  });
  it("queues task links offline and rejects moving a session between PRs", () => {
    linkContext({
      source: "claude",
      session: "s",
      repo: "acme/app",
      task: "ticket-1",
    });
    linkContext({ source: "claude", session: "s", repo: "acme/app", pr: 1 });
    expect(() =>
      linkContext({ source: "claude", session: "s", repo: "acme/app", pr: 2 }),
    ).toThrow("different PR");
    expect(collectorStatus().pending).toBe(2);
  });
  it("stores credentials with restricted file permissions and no tokens in service files", () => {
    writeConnection({
      server: "https://blackbox.test",
      token: "SECRET",
      device_id: "d",
      connected_at: new Date().toISOString(),
    });
    expect(
      fs.statSync(path.join(dir, "connector/connection.json")).mode & 0o777,
    ).toBe(0o600);
    for (const platform of ["darwin", "linux"] as const) {
      const result = serviceDefinition(platform, dir);
      expect(result.content).not.toContain("SECRET");
      expect(result.content).toContain("collector");
      expect(result.file.startsWith(dir)).toBe(true);
    }
  });
  it("recognizes GitHub SSH/HTTPS remotes without accepting another host", () => {
    expect(parseRemote("git@github.com:acme/app.git")).toBe("acme/app");
    expect(parseRemote("https://github.com/acme/app")).toBe("acme/app");
    expect(parseRemote("https://github.com.evil/acme/app")).toBeNull();
  });
  it("previews historical PR links and rates through a read-only connection", () => {
    const pr: PullRequestSnapshot = {
      id: "github:10:1",
      repo_id: "10",
      repo: "acme/app",
      number: 1,
      url: "https://github.com/acme/app/pull/1",
      title: "Feature",
      body: "",
      state: "closed",
      created_at: "2026-10-30T00:00:00Z",
      updated_at: "2026-11-02T00:00:00Z",
      closed_at: "2026-11-02T00:00:00Z",
      merged_at: "2026-11-02T00:00:00Z",
      merge_sha: "a".repeat(40),
      base_sha: "b".repeat(40),
      head_sha: "c".repeat(40),
      base_branch: "main",
      delivery_branch: "main",
      synced_at: "2026-11-03T00:00:00Z",
      commits: [],
      checks: [],
      integrity_findings: [],
      audit_complete: false,
      regression_refs: [],
      files: [],
      linked_issues: [],
    };
    saveSnapshot(pr);
    withStore((db) => {
      insertUsageEvents(db, [usage]);
      upsertModelRate(db, {
        model: "claude-test",
        input_per_m: 1,
        output_per_m: 2,
        cache_read_per_m: 0.1,
        cache_write_per_m: 1.25,
        cache_write_1h_per_m: 2,
        effective_date: "2026-01-01",
        source: "exact",
      });
    });
    addLink({
      kind: "usage-event",
      source_key: "native-request",
      delivery_id: pr.id,
    });
    const before = withStore((db) =>
      db.prepare("SELECT * FROM usage_events").all(),
    );
    const records = [...historyRecords(["acme/app"], manifest)];
    const u = records.find((r) => r.kind === "usage");
    expect(u?.kind === "usage" && u.prs).toEqual([1]);
    expect(
      records.some(
        (r) => r.kind === "history" && r.payload.table === "model_rates",
      ),
    ).toBe(true);
    expect(
      withStore((db) => db.prepare("SELECT * FROM usage_events").all()),
    ).toEqual(before);
    expect(
      withConnector((db) => db.prepare("SELECT count(*) n FROM outbox").get()),
    ).toEqual({ n: 0 });
  });
});
