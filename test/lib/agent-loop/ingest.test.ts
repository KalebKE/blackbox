import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import valid from "../../../contracts/agent-loop-telemetry/v1/fixtures/batch-valid.json";
import duplicate from "../../../contracts/agent-loop-telemetry/v1/fixtures/batch-duplicate.json";
import invalid from "../../../contracts/agent-loop-telemetry/v1/fixtures/batch-invalid.json";
import { tmpDir } from "../../helpers/tmp";
import { ingestAgentLoopBatch } from "@/lib/agent-loop/ingest";
import { rebuildAgentLoopProjections } from "@/lib/agent-loop/projections";
import { SCHEMA_VERSION, schemaVersion, withStore } from "@/lib/store";

let tmp: { dir: string; cleanup: () => void };
let dbPath: string;

beforeEach(() => {
  tmp = tmpDir("agent-loop-ingest");
  dbPath = path.join(tmp.dir, "store.db");
});

afterEach(() => tmp.cleanup());

describe("agent loop observation ingestion", () => {
  it("appends a lifecycle, projects it, and converges exact replays", () => {
    const first = ingestAgentLoopBatch(valid, dbPath);
    expect("errors" in first).toBe(false);
    if ("errors" in first) return;
    expect(first).toMatchObject({
      accepted: 7,
      duplicates: 0,
      rejected: [],
      rejected_count: 0,
      projections: { tasks: 1, decisions: 1, runs: 1, evaluations: 1, outcomes: 1 },
    });

    const replay = ingestAgentLoopBatch(valid, dbPath);
    expect("errors" in replay).toBe(false);
    if ("errors" in replay) return;
    expect(replay).toMatchObject({ accepted: 0, duplicates: 7, rejected_count: 0 });
    expect(ingestAgentLoopBatch(duplicate, dbPath)).toMatchObject({
      accepted: 0,
      duplicates: 1,
      rejected_count: 0,
    });

    withStore((db) => {
      expect(schemaVersion(db)).toBe(SCHEMA_VERSION);
      const raw = db
        .prepare("SELECT envelope_json FROM agent_loop_observations WHERE event_id = ?")
        .get("evt-wi-42-admitted") as { envelope_json: string };
      expect(JSON.parse(raw.envelope_json).payload.unknown_future_field).toEqual({
        must: "survive",
      });
      const decision = db
        .prepare("SELECT arm_id, billing_mode FROM agent_loop_decisions")
        .get() as { arm_id: string; billing_mode: string };
      expect(decision).toEqual({
        arm_id: "openai/gpt-5.6-sol/high/codex",
        billing_mode: "subscription",
      });
      const outcome = db
        .prepare("SELECT success, quality_json FROM agent_loop_outcomes")
        .get() as { success: number; quality_json: string };
      expect(outcome.success).toBe(1);
      expect(JSON.parse(outcome.quality_json).clean).toBe(true);
    }, dbPath);
  });

  it("partially accepts valid rows and reports invalid rows and id collisions", () => {
    expect(ingestAgentLoopBatch(valid, dbPath)).toMatchObject({ accepted: 7 });
    const admitted = structuredClone(valid.observations[0]);
    admitted.event_id = "evt-wi-43-admitted";
    admitted.task_id = "wi-43";
    admitted.episode_id = "wi-43:1";
    const partial = ingestAgentLoopBatch(
      { schema_version: "1.0", observations: [admitted, invalid.observations[0]] },
      dbPath,
    );
    expect("errors" in partial).toBe(false);
    if ("errors" in partial) return;
    expect(partial).toMatchObject({ accepted: 1, duplicates: 0, rejected_count: 1 });
    expect(partial.rejected[0]).toMatchObject({
      event_id: "evt-invalid-no-run",
      code: "invalid_observation",
    });

    const collision = structuredClone(valid.observations[5]);
    collision.payload.status = "failed";
    collision.payload.success = false;
    const result = ingestAgentLoopBatch(
      { schema_version: "1.0", observations: [collision] },
      dbPath,
    );
    expect("errors" in result).toBe(false);
    if ("errors" in result) return;
    expect(result.rejected).toEqual([
      {
        event_id: "evt-wi-42-completed",
        code: "event_id_collision",
        message: "event_id already exists with different immutable content",
      },
    ]);
  });

  it("rebuilds every disposable projection from the immutable ledger", () => {
    expect(ingestAgentLoopBatch(valid, dbPath)).toMatchObject({ accepted: 7 });
    withStore((db) => {
      db.exec(`
        DELETE FROM agent_loop_tasks;
        DELETE FROM agent_loop_decisions;
        DELETE FROM agent_loop_runs;
        DELETE FROM agent_loop_evaluations;
        DELETE FROM agent_loop_outcomes;
      `);
      expect(rebuildAgentLoopProjections(db)).toEqual({
        tasks: 1,
        decisions: 1,
        runs: 1,
        evaluations: 1,
        outcomes: 1,
      });
      expect(
        (db.prepare("SELECT COUNT(*) AS n FROM agent_loop_observations").get() as { n: number }).n,
      ).toBe(7);
      expect(() =>
        db.prepare("UPDATE agent_loop_observations SET event_name = 'changed'").run(),
      ).toThrow("agent_loop_observations is immutable");
      expect(() => db.prepare("DELETE FROM agent_loop_observations").run()).toThrow(
        "agent_loop_observations is immutable",
      );
    }, dbPath);
  });
});
