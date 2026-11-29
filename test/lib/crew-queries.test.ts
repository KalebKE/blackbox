import { legacyQualityByModel, qualityByModel, workflowQualityByModel } from "@/lib/crew-queries";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createFixtureDb,
  insertArchivedEvent,
  insertEvent,
  insertExecution,
  insertRunSnapshot,
  runState,
} from "../helpers/fixture-db";
import { tmpDir } from "../helpers/tmp";

let tmp: { dir: string; cleanup: () => void };

beforeEach(() => {
  tmp = tmpDir("crewq");
});

afterEach(() => tmp.cleanup());

function iso(daysAgo: number): string {
  return new Date(Date.now() + daysAgo * 86_400_000).toISOString();
}

describe("legacyQualityByModel on node_executions", () => {
  it("attributes to the LAST implementing execution, not the first", () => {
    const p = createFixtureDb(tmp.dir);
    // Escalation ladder: a weak arm runs, then a stronger one finishes it.
    // Crediting the first would blame the model that did not ship the code.
    insertExecution(p, {
      node_id: "implementing",
      model: "weak",
      started_at: iso(-3),
    });
    insertExecution(p, {
      node_id: "implementing",
      model: "strong",
      started_at: iso(-2),
    });
    insertExecution(p, {
      node_id: "local_review",
      exit_status: "pass",
      started_at: iso(-1),
    });

    const rows = legacyQualityByModel(30, p);
    expect(rows.map((r) => r.model)).toEqual(["strong"]);
    expect(rows[0].review_pass).toBe(1);
  });

  it("reads review outcomes from exit_status, ignoring operator overrides", () => {
    const p = createFixtureDb(tmp.dir);
    insertExecution(p, {
      work_item_id: "a",
      node_id: "implementing",
      model: "m",
      started_at: iso(-3),
    });
    insertExecution(p, {
      work_item_id: "a",
      node_id: "local_review",
      exit_status: "pass",
      started_at: iso(-2),
    });
    insertExecution(p, {
      work_item_id: "b",
      node_id: "implementing",
      model: "m",
      started_at: iso(-3),
    });
    insertExecution(p, {
      work_item_id: "b",
      node_id: "local_review",
      exit_status: "hold",
      started_at: iso(-2),
    });
    insertExecution(p, {
      work_item_id: "c",
      node_id: "implementing",
      model: "m",
      started_at: iso(-3),
    });
    // A human waving it through is not the model passing review.
    insertExecution(p, {
      work_item_id: "c",
      node_id: "local_review",
      exit_status: "force_approved",
      started_at: iso(-2),
    });
    insertExecution(p, {
      work_item_id: "d",
      node_id: "implementing",
      model: "m",
      started_at: iso(-3),
    });
    insertExecution(p, {
      work_item_id: "d",
      node_id: "local_review",
      exit_status: "session_exited",
      started_at: iso(-2),
    });

    const [row] = legacyQualityByModel(30, p);
    expect(row.review_pass).toBe(1);
    expect(row.review_fail).toBe(1);
    expect(row.review_pass_rate).toBeCloseTo(0.5, 3);
  });

  it("counts CI from events across BOTH the live and archived tables", () => {
    const p = createFixtureDb(tmp.dir);
    insertExecution(p, {
      work_item_id: "a",
      node_id: "implementing",
      model: "m",
      started_at: iso(-3),
    });
    insertEvent(p, {
      work_item_id: "a",
      event_type: "ci_passed",
      created_at: iso(-2),
    });
    insertExecution(p, {
      work_item_id: "b",
      node_id: "implementing",
      model: "m",
      started_at: iso(-3),
    });
    // Crew rotates older events into an archive table; ignoring it loses the
    // majority of history (395k archived rows vs 67k live on the real store).
    insertArchivedEvent(p, {
      work_item_id: "b",
      event_type: "ci_failed",
      created_at: iso(-2),
    });

    const [row] = legacyQualityByModel(30, p);
    expect(row.ci_pass).toBe(1);
    expect(row.ci_fail).toBe(1);
    expect(row.ci_pass_rate).toBeCloseTo(0.5, 3);
  });

  it("omits phantom models and work items whose gates never ran", () => {
    const p = createFixtureDb(tmp.dir);
    insertExecution(p, {
      work_item_id: "a",
      node_id: "implementing",
      model: "real",
      started_at: iso(-3),
    });
    insertExecution(p, {
      work_item_id: "a",
      node_id: "local_review",
      exit_status: "pass",
      started_at: iso(-2),
    });
    // Ran, but no gate ever fired — a row of dashes is noise, not coverage.
    insertExecution(p, {
      work_item_id: "b",
      node_id: "implementing",
      model: "no-gates",
      started_at: iso(-3),
    });
    // Harness placeholder for an interrupt, not a model that did work.
    insertExecution(p, {
      work_item_id: "c",
      node_id: "implementing",
      model: "<synthetic>",
      started_at: iso(-3),
    });
    insertExecution(p, {
      work_item_id: "c",
      node_id: "local_review",
      exit_status: "pass",
      started_at: iso(-2),
    });

    expect(legacyQualityByModel(30, p).map((r) => r.model)).toEqual(["real"]);
  });

  it("respects the window and degrades to empty without a store", () => {
    const p = createFixtureDb(tmp.dir);
    insertExecution(p, {
      node_id: "implementing",
      model: "m",
      started_at: iso(-90),
    });
    insertExecution(p, {
      node_id: "local_review",
      exit_status: "pass",
      started_at: iso(-90),
    });
    expect(legacyQualityByModel(30, p)).toEqual([]);
    expect(legacyQualityByModel(365, p)).toHaveLength(1);
    expect(legacyQualityByModel(30, path.join(tmp.dir, "nope.db"))).toEqual([]);
  });
});

describe("workflowQualityByModel on desktop workflow runs", () => {
  it("credits the LAST implementation execution's reported model with the run's gates", () => {
    const p = createFixtureDb(tmp.dir);
    insertRunSnapshot(
      p,
      "run-1",
      runState("run-1", {
        reviews: ["failed", "failed", "passed"],
        ci: "failed",
        executions: [
          { node_id: "implementation-a-task-1", created_at: iso(-3), result: { usage: { model: "weak" } } },
          { node_id: "review", created_at: iso(-2), result: { usage: { model: "reviewer" } } },
          // The route said opus; the provider reported what actually ran.
          { node_id: "implementation-a-task-1", created_at: iso(-1), selection: { model: "opus" }, result: { usage: { model: "strong" } } },
        ],
      }),
    );
    expect(workflowQualityByModel(30, p)).toEqual([
      {
        model: "strong",
        review_pass: 1,
        review_fail: 2,
        review_pass_rate: 0.3333,
        ci_pass: 0,
        ci_fail: 1,
        ci_pass_rate: 0,
      },
    ]);
  });

  it("drops runs with no implementation model, outside the window, or without gates", () => {
    const p = createFixtureDb(tmp.dir);
    insertRunSnapshot(p, "no-model", runState("no-model", { executions: [{ node_id: "implementation", created_at: iso(-1) }] }));
    insertRunSnapshot(p, "old", runState("old", { implementation_at: iso(-90) }));
    insertRunSnapshot(p, "pending", runState("pending", { reviews: [], ci: "pending" }));
    expect(workflowQualityByModel(30, p)).toEqual([]);
    expect(workflowQualityByModel(365, p).map((r) => r.model)).toEqual(["claude-opus-5-5"]);
  });

  it("qualityByModel sums workflow runs with configured legacy history per model", () => {
    const desktop = createFixtureDb(tmp.dir, "desktop.db");
    insertRunSnapshot(desktop, "run-1", runState("run-1", { implementation_model: "m" }));
    const legacy = createFixtureDb(tmp.dir, "legacy.db");
    insertExecution(legacy, { node_id: "implementing", model: "m", started_at: iso(-3) });
    insertExecution(legacy, { node_id: "local_review", exit_status: "hold", started_at: iso(-2) });

    expect(qualityByModel(30, { eventsDbPath: desktop, legacyEventsDbPath: legacy })).toEqual([
      expect.objectContaining({ model: "m", review_pass: 1, review_fail: 1, ci_pass: 1 }),
    ]);
    // No legacy store configured (vitest pins none): workflow runs only.
    expect(qualityByModel(30, { eventsDbPath: desktop })).toEqual([
      expect.objectContaining({ model: "m", review_pass: 1, review_fail: 0 }),
    ]);
  });
});
