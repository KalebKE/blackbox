import { afterEach, beforeEach, describe, expect, it } from "vitest";
import path from "node:path";
import Database from "better-sqlite3";
import { tmpDir } from "../helpers/tmp";
import {
  createFixtureDb,
  insertArchivedEvent,
  insertEvent,
  insertExecution,
} from "../helpers/fixture-db";
import {
  implCoverage,
  MATRIX_BUCKETS,
  modelComplexityMatrix,
  qualityByModel,
  TIER_ROUTING_ANCHOR,
} from "@/lib/crew-queries";

let tmp: { dir: string; cleanup: () => void };
let eventsPath: string;

beforeEach(() => {
  tmp = tmpDir("crewq");
  eventsPath = createFixtureDb(tmp.dir);
});

afterEach(() => tmp.cleanup());

function seedWi(
  wi: string,
  model: string,
  sizeLabel: string,
  outcome: "merged" | "failed" | "human_required",
): void {
  insertEvent(eventsPath, {
    work_item_id: wi,
    event_type: "cost_synced",
    node_id: "implementing",
    payload: { model },
  });
  insertEvent(eventsPath, {
    work_item_id: wi,
    event_type: "node_entered",
    node_id: "intake",
    payload: { labels: [`effort/${sizeLabel}`] },
  });
  if (outcome === "merged") {
    insertEvent(eventsPath, {
      work_item_id: wi,
      event_type: "terminal_reached",
      payload: { outcome: "merged" },
    });
  } else if (outcome === "failed") {
    insertEvent(eventsPath, {
      work_item_id: wi,
      event_type: "terminal_reached",
      payload: { outcome: "failed" },
    });
  } else {
    insertEvent(eventsPath, {
      work_item_id: wi,
      event_type: "terminal_reached",
      payload: { outcome: "escalated", final_node: "human_required" },
    });
  }
}

function iso(daysAgo: number): string {
  return new Date(Date.now() + daysAgo * 86_400_000).toISOString();
}

describe("modelComplexityMatrix", () => {
  it("computes per-model success rates by size bucket; operator outcomes excluded", () => {
    seedWi("wi1", "gpt-5.5", "m", "merged");
    seedWi("wi2", "gpt-5.5", "m", "merged");
    seedWi("wi3", "gpt-5.5", "m", "failed");
    // human_required is EXCLUDED, not a failure
    seedWi("wi4", "gpt-5.5", "m", "human_required");

    const matrix = modelComplexityMatrix(30, eventsPath);
    expect(matrix.rows).toHaveLength(1);
    const cell = matrix.rows[0].by_bucket.medium;
    expect(cell.n).toBe(3);
    expect(cell.rate).toBeCloseTo(2 / 3, 3);
    expect(cell.reliable).toBe(false); // n < 5
    expect(Object.keys(matrix.rows[0].by_bucket).sort()).toEqual([...MATRIX_BUCKETS].sort());
  });

  it("non-pipeline visibility rows are excluded", () => {
    seedWi("wi9", "gpt-5.5", "s", "merged");
    const db = new Database(eventsPath);
    db.prepare(
      "INSERT INTO work_item_visibility (work_item_id, repo_id, kind) VALUES (?,?,?)",
    ).run("wi9", "billfold", "diagnostic");
    db.close();

    expect(modelComplexityMatrix(30, eventsPath).rows).toEqual([]);
  });

  it("since never precedes the tier-routing anchor", () => {
    const matrix = modelComplexityMatrix(100_000, eventsPath);
    expect(matrix.since_iso).toBe(TIER_ROUTING_ANCHOR);
  });
});

describe("qualityByModel on node_executions", () => {
  it("attributes to the LAST implementing execution, not the first", () => {
    const p = createFixtureDb(tmp.dir);
    // Escalation ladder: a weak arm runs, then a stronger one finishes it.
    // Crediting the first would blame the model that did not ship the code.
    insertExecution(p, { node_id: "implementing", model: "weak", started_at: iso(-3) });
    insertExecution(p, { node_id: "implementing", model: "strong", started_at: iso(-2) });
    insertExecution(p, { node_id: "local_review", exit_status: "pass", started_at: iso(-1) });

    const rows = qualityByModel(30, p);
    expect(rows.map((r) => r.model)).toEqual(["strong"]);
    expect(rows[0].review_pass).toBe(1);
  });

  it("reads review outcomes from exit_status, ignoring operator overrides", () => {
    const p = createFixtureDb(tmp.dir);
    insertExecution(p, { work_item_id: "a", node_id: "implementing", model: "m", started_at: iso(-3) });
    insertExecution(p, { work_item_id: "a", node_id: "local_review", exit_status: "pass", started_at: iso(-2) });
    insertExecution(p, { work_item_id: "b", node_id: "implementing", model: "m", started_at: iso(-3) });
    insertExecution(p, { work_item_id: "b", node_id: "local_review", exit_status: "hold", started_at: iso(-2) });
    insertExecution(p, { work_item_id: "c", node_id: "implementing", model: "m", started_at: iso(-3) });
    // A human waving it through is not the model passing review.
    insertExecution(p, { work_item_id: "c", node_id: "local_review", exit_status: "force_approved", started_at: iso(-2) });
    insertExecution(p, { work_item_id: "d", node_id: "implementing", model: "m", started_at: iso(-3) });
    insertExecution(p, { work_item_id: "d", node_id: "local_review", exit_status: "session_exited", started_at: iso(-2) });

    const [row] = qualityByModel(30, p);
    expect(row.review_pass).toBe(1);
    expect(row.review_fail).toBe(1);
    expect(row.review_pass_rate).toBeCloseTo(0.5, 3);
  });

  it("counts CI from events across BOTH the live and archived tables", () => {
    const p = createFixtureDb(tmp.dir);
    insertExecution(p, { work_item_id: "a", node_id: "implementing", model: "m", started_at: iso(-3) });
    insertEvent(p, { work_item_id: "a", event_type: "ci_passed", created_at: iso(-2) });
    insertExecution(p, { work_item_id: "b", node_id: "implementing", model: "m", started_at: iso(-3) });
    // Crew rotates older events into an archive table; ignoring it loses the
    // majority of history (395k archived rows vs 67k live on the real store).
    insertArchivedEvent(p, { work_item_id: "b", event_type: "ci_failed", created_at: iso(-2) });

    const [row] = qualityByModel(30, p);
    expect(row.ci_pass).toBe(1);
    expect(row.ci_fail).toBe(1);
    expect(row.ci_pass_rate).toBeCloseTo(0.5, 3);
  });

  it("reports how much of the window it could NOT attribute", () => {
    const p = createFixtureDb(tmp.dir);
    insertExecution(p, { work_item_id: "a", node_id: "implementing", model: "m", started_at: iso(-2) });
    // node_executions.model is NULL for a large minority of real rows; the
    // panel must say so rather than quietly shrinking its denominator.
    insertExecution(p, { work_item_id: "b", node_id: "implementing", model: null, started_at: iso(-2) });
    insertExecution(p, { work_item_id: "c", node_id: "implementing", model: null, started_at: iso(-2) });

    expect(implCoverage(30, p)).toEqual({ attributed: 1, total: 3 });
  });

  it("omits phantom models and work items whose gates never ran", () => {
    const p = createFixtureDb(tmp.dir);
    insertExecution(p, { work_item_id: "a", node_id: "implementing", model: "real", started_at: iso(-3) });
    insertExecution(p, { work_item_id: "a", node_id: "local_review", exit_status: "pass", started_at: iso(-2) });
    // Ran, but no gate ever fired — a row of dashes is noise, not coverage.
    insertExecution(p, { work_item_id: "b", node_id: "implementing", model: "no-gates", started_at: iso(-3) });
    // Harness placeholder for an interrupt, not a model that did work.
    insertExecution(p, { work_item_id: "c", node_id: "implementing", model: "<synthetic>", started_at: iso(-3) });
    insertExecution(p, { work_item_id: "c", node_id: "local_review", exit_status: "pass", started_at: iso(-2) });

    expect(qualityByModel(30, p).map((r) => r.model)).toEqual(["real"]);
  });

  it("respects the window and degrades to empty without a store", () => {
    const p = createFixtureDb(tmp.dir);
    insertExecution(p, { node_id: "implementing", model: "m", started_at: iso(-90) });
    insertExecution(p, { node_id: "local_review", exit_status: "pass", started_at: iso(-90) });
    expect(qualityByModel(30, p)).toEqual([]);
    expect(qualityByModel(365, p)).toHaveLength(1);
    expect(qualityByModel(30, path.join(tmp.dir, "nope.db"))).toEqual([]);
  });
});
