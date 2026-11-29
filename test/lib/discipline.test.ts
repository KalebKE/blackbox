import {
  coverageMatrix,
  editsRows,
  outcomeRows,
  reasoningByEffort,
  thinkingPoints,
} from "@/lib/discipline";
import {
  insertUsageEvents,
  upsertSessionBehavior,
  withStore,
  type UsageEventRow,
} from "@/lib/store";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createFixtureDb,
  insertEvent,
  insertExecution,
} from "../helpers/fixture-db";
import { tmpDir } from "../helpers/tmp";

let tmp: { dir: string; cleanup: () => void };
let dbPath: string;

beforeEach(() => {
  tmp = tmpDir("discipline");
  dbPath = path.join(tmp.dir, "store.db");
});

afterEach(() => tmp.cleanup());

const nowIso = () => new Date().toISOString();

function event(
  dedup: string,
  extra: Partial<UsageEventRow> = {},
): UsageEventRow {
  return {
    ts: nowIso(),
    source: "codex",
    agent: "codex",
    model: "gpt-5.6-terra",
    session_id: "s1",
    input_tokens: 100,
    output_tokens: 100,
    reasoning_tokens: 0,
    dedup_key: dedup,
    ...extra,
  };
}

function seed(rows: UsageEventRow[]): void {
  withStore((db) => insertUsageEvents(db, rows), dbPath);
}

describe("reasoningByEffort", () => {
  it("share per model × effort; claude excluded; rows by volume", () => {
    seed([
      event("t1", {
        requested_effort: "high",
        reasoning_tokens: 2,
        output_tokens: 98,
      }),
      event("t2", {
        requested_effort: "xhigh",
        reasoning_tokens: 3,
        output_tokens: 97,
      }),
      event("t3", {
        requested_effort: "xhigh",
        reasoning_tokens: 1,
        output_tokens: 99,
      }),
      event("s1", {
        model: "gpt-5.6-sol",
        requested_effort: "xhigh",
        reasoning_tokens: 60,
        output_tokens: 40,
      }),
      event("c1", { agent: "claude-code", model: "claude-opus-4-8" }),
    ]);

    const { cols, rows } = reasoningByEffort(30, dbPath);
    expect(cols).toEqual(["low", "medium", "high", "xhigh"]);
    expect(rows.map((r) => r.model)).toEqual(["gpt-5.6-terra", "gpt-5.6-sol"]);

    const terra = rows[0];
    expect(terra.cells[0]).toEqual({ share: null, n: 0 });
    expect(terra.cells[2].n).toBe(1);
    expect(terra.cells[2].share).toBeCloseTo(0.02, 3);
    expect(terra.cells[3].n).toBe(2);
    expect(terra.cells[3].share).toBeCloseTo(0.02, 3);

    const sol = rows[1];
    expect(sol.cells[3].share).toBeCloseTo(0.6, 3);
  });

  it("nil-effort rows add an unspecified column only when present", () => {
    seed([
      event("n1", {
        requested_effort: null,
        reasoning_tokens: 10,
        output_tokens: 90,
      }),
    ]);
    const { cols, rows } = reasoningByEffort(30, dbPath);
    expect(cols).toEqual(["unspecified", "low", "medium", "high", "xhigh"]);
    expect(rows[0].cells[0].n).toBe(1);
    expect(rows[0].cells[0].share).toBeCloseTo(0.1, 3);
  });

  it("window excludes old events", () => {
    seed([
      event("old", { ts: "2020-01-01T00:00:00Z", requested_effort: "high" }),
    ]);
    expect(reasoningByEffort(30, dbPath).rows).toEqual([]);
  });
});

describe("thinkingPoints", () => {
  it("ratio + depth per claude model; codex excluded", () => {
    seed([
      event("th1", {
        agent: "claude-code",
        model: "claude-fable-5",
        thinking_chars: 500,
        thinking_turns: 1,
      }),
      event("th2", {
        agent: "claude-code",
        model: "claude-fable-5",
        thinking_chars: 576,
        thinking_turns: 1,
      }),
      event("th3", {
        agent: "claude-code",
        model: "claude-fable-5",
        thinking_chars: 0,
        thinking_turns: 0,
      }),
      event("th4", { requested_effort: "high" }),
    ]);

    const points = thinkingPoints(30, dbPath);
    expect(points).toHaveLength(1);
    expect(points[0].model).toBe("claude-fable-5");
    expect(points[0].ratio).toBeCloseTo(2 / 3, 3);
    expect(points[0].depth).toBe(538);
    expect(points[0].n).toBe(3);
  });
});

describe("editsRows", () => {
  it("pct per (model, source) from session_behavior in window", () => {
    withStore((db) => {
      upsertSessionBehavior(db, {
        source: "claude",
        session_id: "s1",
        model: "claude-fable-5",
        session_at: nowIso(),
        edits_total: 16,
        edits_wo_read: 2,
      });
      upsertSessionBehavior(db, {
        source: "claude",
        session_id: "s2",
        model: "claude-fable-5",
        session_at: nowIso(),
        edits_total: 8,
        edits_wo_read: 1,
      });
      upsertSessionBehavior(db, {
        source: "claude",
        session_id: "s3",
        model: "claude-fable-5",
        session_at: "2020-01-01T00:00:00Z",
        edits_total: 100,
        edits_wo_read: 100,
      });
    }, dbPath);

    const rows = editsRows(30, dbPath);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      model: "claude-fable-5",
      source: "claude",
      n: 24,
    });
    expect(rows[0].pct).toBeCloseTo(12.5, 3);
  });
});

describe("outcomeRows", () => {
  it("delegates to qualityByModel, reporting rework as a rate over gates run", () => {
    // Legacy pipeline history (the desktop store is absent here).
    const eventsPath = createFixtureDb(tmp.dir);
    // Model and review come from node_executions (crew's durable projection);
    // CI is still an event. The old cost_synced path crew deprecated covered
    // ~3% of the fleet.
    insertExecution(eventsPath, { node_id: "implementing", model: "gpt-5.5" });
    insertExecution(eventsPath, {
      node_id: "local_review",
      exit_status: "pass",
    });
    insertExecution(eventsPath, {
      node_id: "local_review",
      exit_status: "hold",
    });
    insertEvent(eventsPath, { event_type: "ci_passed" });

    const rows = outcomeRows(30, { legacyEventsDbPath: eventsPath });
    // rework is a RATE over gates run (1 fail of 3), so it shares an axis
    // with the two pass rates it is drawn beside.
    expect(rows).toEqual([
      {
        model: "gpt-5.5",
        review_pass_rate: 0.5,
        ci_pass_rate: 1,
        rework_rate: 1 / 3,
        n: 3,
      },
    ]);
  });

  it("degrades to empty when both stores are absent", () => {
    const missing = path.join(tmp.dir, "missing.db");
    expect(outcomeRows(30, { eventsDbPath: missing, legacyEventsDbPath: missing })).toEqual([]);
  });
});

describe("coverageMatrix", () => {
  it("states which signal each source can report", () => {
    const bySource = new Map(coverageMatrix().map((e) => [e.source, e]));
    expect(bySource.get("claude")?.signals.reasoning_share).toBe("no");
    expect(bySource.get("claude")?.signals.thinking_depth).toBe("partial");
    expect(bySource.get("codex")?.signals.reasoning_share).toBe("yes");
    expect(bySource.get("codex")?.signals.edits_wo_read).toBe("partial");
    expect(bySource.get("litellm")?.signals.reasoning_share).toBe("no");
    expect(bySource.get("claude")?.reasons.reasoning_share).toBeTruthy();
  });
});
