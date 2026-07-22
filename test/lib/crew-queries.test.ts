import { afterEach, beforeEach, describe, expect, it } from "vitest";
import path from "node:path";
import Database from "better-sqlite3";
import { tmpDir } from "../helpers/tmp";
import { createFixtureDb, insertEvent } from "../helpers/fixture-db";
import { MATRIX_BUCKETS, modelComplexityMatrix, TIER_ROUTING_ANCHOR } from "@/lib/crew-queries";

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
