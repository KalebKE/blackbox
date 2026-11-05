import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { withStore, insertUsageEvents, upsertModelRate } from "@/lib/store";
import {
  saveSnapshot,
  addLink,
  preferNativeCosts,
} from "@/lib/deliveries/ledger";
import { assessmentHash } from "@/lib/deliveries/assessor";
import { deliveryDashboard } from "@/lib/deliveries/economics";
import { ingestAgentLoopBatch } from "@/lib/agent-loop/ingest";
import { historyRecords } from "@/lib/connector/history";
import { ingestSync } from "@/lib/team/sync";
import { withTeam } from "@/lib/team/db";
import { issueDevice, type Principal } from "@/lib/team/auth";
import { assessment, cfg, pr, observation } from "../deliveries/fixtures";
let dir: string, source: string, target: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "blackbox-import-"));
  source = path.join(dir, "source.db");
  target = path.join(dir, "target.db");
  vi.stubEnv("BLACKBOX_STORE_DB", source);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});
it("imports assessments and exact dated usage costs, resumes, and reconciles source totals", () => {
  const snapshot = pr();
  saveSnapshot(snapshot);
  withStore((db) => {
    insertUsageEvents(db, [
      {
        dedup_key: "native",
        source: "claude",
        session_id: "s",
        model: "m",
        ts: "2026-10-31T00:00:00Z",
        input_tokens: 1000000,
        output_tokens: 1000,
        cache_write_tokens: 1000,
        cache_write_1h_tokens: 800,
        cost_usd_reported: 2,
        project: "acme/app",
      },
    ]);
    upsertModelRate(db, {
      model: "m",
      input_per_m: 1,
      output_per_m: 2,
      cache_read_per_m: 0.1,
      cache_write_per_m: 1.25,
      cache_write_1h_per_m: 2,
      effective_date: "2026-01-01",
      source: "exact",
    });
    db.prepare(
      "INSERT INTO delivery_assessments VALUES(?,?,?,?,?,?,?,?,?,?)",
    ).run(
      "assessed",
      snapshot.id,
      assessmentHash([snapshot]),
      "test-config",
      snapshot.synced_at,
      "complete",
      JSON.stringify(assessment),
      0.01,
      "{}",
      null,
    );
  });
  addLink({
    kind: "session",
    source_key: '["claude","s"]',
    delivery_id: snapshot.id,
  });
  const observations = [
    observation("admit", "agent_loop.task.admitted", {
      github: { repository_id: "42", pull_request: 1 },
    }),
    observation(
      "run",
      "agent_loop.run.completed",
      {
        status: "success",
        arm: { arm_id: "m", model: "m" },
        usage: { input_tokens: 1000000, output_tokens: 1000 },
        costs: { charged_usd: 2, api_equivalent_usd: 2 },
      },
      { run_id: "r" },
    ),
  ];
  ingestAgentLoopBatch({ schema_version: "1.0", observations });
  preferNativeCosts({
    task_id: "task",
    episode_id: "episode",
    run_count: 1,
    native_input_tokens: 1000000,
    native_output_tokens: 1000,
    proof_hash: "known",
  });
  const before = deliveryDashboard({ cfg, configuration: "test-config" })
    .deliveries[0];
  const records = [
    ...historyRecords(
      ["acme/app"],
      { role: "admin", repos: [{ id: "42", name: "acme/app" }] },
      source,
    ),
  ];
  vi.stubEnv("BLACKBOX_STORE_DB", target);
  vi.stubEnv("BLACKBOX_MODE", "team");
  withTeam((db) => {
    db.prepare("INSERT INTO team_members VALUES('1','alice','admin',1)").run();
    db.prepare("INSERT INTO team_repos VALUES('42','acme/app','i')").run();
  });
  const d = issueDevice("1", "importer"),
    p: Principal = {
      memberId: "1",
      role: "admin",
      deviceId: d.id,
      repos: null,
      browser: false,
    };
  const result = ingestSync({ schema_version: "1.0", records }, p);
  expect(result.results.filter((r) => r.status === "rejected")).toEqual([]);
  const after = deliveryDashboard({ cfg, configuration: "test-config" })
    .deliveries[0];
  expect(after.costs.api_equivalent_usd).toEqual(
    before.costs.api_equivalent_usd,
  );
  expect(after.costs.charged_usd).toEqual(before.costs.charged_usd);
  expect(after.assessment).toEqual(before.assessment);
  expect(after.execution).toEqual(before.execution);
  expect(
    ingestSync({ schema_version: "1.0", records }, p).results.every(
      (r) => r.status === "duplicate",
    ),
  ).toBe(true);
  expect(
    withStore((db) =>
      db.prepare("SELECT count(*) n FROM delivery_assessments").get(),
    ),
  ).toEqual({ n: 1 });
});
