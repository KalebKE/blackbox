import { afterEach, beforeEach, describe, expect, it } from "vitest";
import path from "node:path";
import { tmpDir } from "../helpers/tmp";
import {
  IDLE_CAP_MS,
  activitySummary,
  stateIntervals,
  type ActivityEvent,
} from "@/lib/agent-activity";
import { insertAgentEvents, withStore } from "@/lib/store";

let tmp: { dir: string; cleanup: () => void };
let dbPath: string;

beforeEach(() => {
  tmp = tmpDir("agent-activity");
  dbPath = path.join(tmp.dir, "store.db");
});

afterEach(() => tmp.cleanup());

const T0 = 1786000000000;
const MIN = 60_000;

function ev(over: Partial<ActivityEvent> = {}): ActivityEvent {
  return {
    provider: "claude",
    session_id: "s1",
    agent_id: "main",
    ms: T0,
    state: "thinking",
    activity: null,
    event: "UserPromptSubmit",
    success: null,
    ...over,
  };
}

describe("stateIntervals", () => {
  it("closes each span with the next event in the same session", () => {
    const iv = stateIntervals([
      ev({ ms: T0, state: "thinking" }),
      ev({ ms: T0 + 2 * MIN, state: "coding", activity: "edit" }),
      ev({ ms: T0 + 5 * MIN, state: "idle" }),
    ]);
    expect(iv).toHaveLength(2);
    expect(iv[0]).toMatchObject({ state: "thinking", start_ms: T0, end_ms: T0 + 2 * MIN });
    expect(iv[1]).toMatchObject({ state: "coding", end_ms: T0 + 5 * MIN });
  });

  it("does not span across sessions or agents", () => {
    const iv = stateIntervals([
      ev({ ms: T0, session_id: "a", state: "coding" }),
      ev({ ms: T0 + MIN, session_id: "b", state: "coding" }),
    ]);
    // Neither has a follower of its own, so both are zero-length, not one
    // long span bridging two unrelated sessions.
    expect(iv).toHaveLength(2);
    expect(iv[0].end_ms).toBe(iv[0].start_ms);
    expect(iv[1].end_ms).toBe(iv[1].start_ms);
  });

  it("caps a span when the session simply stops emitting", () => {
    const iv = stateIntervals([
      ev({ ms: T0, state: "thinking" }),
      ev({ ms: T0 + 6 * 60 * MIN, state: "coding" }), // six hours later
    ]);
    expect(iv[0].capped).toBe(true);
    expect(iv[0].end_ms).toBe(T0 + IDLE_CAP_MS);
  });

  it("opens no span for terminal states", () => {
    expect(stateIntervals([ev({ state: "idle" }), ev({ ms: T0 + MIN, state: "end" })])).toEqual([]);
  });

  it("sorts an out-of-order stream before pairing", () => {
    const iv = stateIntervals([
      ev({ ms: T0 + 2 * MIN, state: "coding" }),
      ev({ ms: T0, state: "thinking" }),
      ev({ ms: T0 + 3 * MIN, state: "idle" }),
    ]);
    expect(iv.map((i) => i.state)).toEqual(["thinking", "coding"]);
    expect(iv[0].end_ms).toBe(T0 + 2 * MIN);
  });
});

describe("activitySummary", () => {
  function seed(rows: Partial<ActivityEvent>[]): void {
    withStore((db) => {
      insertAgentEvents(
        db,
        rows.map((r, i) => {
          const e = ev(r);
          return {
            ts: new Date(e.ms).toISOString(),
            ms: e.ms,
            provider: e.provider,
            session_id: e.session_id,
            agent_id: e.agent_id,
            event: e.event,
            tool: null,
            state: e.state,
            activity: e.activity,
            success: e.success === null ? null : e.success === 1,
            cwd: null,
            dedup_key: `agent-events:seed-${i}`,
          };
        }),
      );
    }, dbPath);
  }

  it("totals hours per provider and state", () => {
    seed([
      { ms: T0, state: "thinking" },
      { ms: T0 + 30 * MIN, state: "coding" },
      { ms: T0 + 60 * MIN, state: "idle" },
    ]);
    const s = activitySummary("all", dbPath);
    const byState = new Map(s.states.map((r) => [r.state, r.hours]));
    expect(byState.get("thinking")).toBeCloseTo(0.5, 2);
    expect(byState.get("coding")).toBeCloseTo(0.5, 2);
    expect(s.sessions).toBe(1);
  });

  it("scores test and build runs from their reported outcomes", () => {
    seed([
      { ms: T0, event: "PostToolUse", activity: "test", success: 0, state: "failure" },
      { ms: T0 + MIN, event: "PostToolUse", activity: "test", success: 1, state: "success" },
      { ms: T0 + 2 * MIN, event: "PostToolUse", activity: "build", success: 1, state: "success" },
    ]);
    const runs = activitySummary("all", dbPath).runs;
    const test = runs.find((r) => r.activity === "test")!;
    expect(test.attempts).toBe(2);
    expect(test.passed).toBe(1);
    expect(test.pass_rate).toBeCloseTo(0.5, 4);
    expect(runs.find((r) => r.activity === "build")!.pass_rate).toBe(1);
  });

  it("ignores announcements and unknown outcomes when scoring runs", () => {
    seed([
      // PreToolUse announced the same run PostToolUse completes.
      { ms: T0, event: "PreToolUse", activity: "test", success: null },
      { ms: T0 + MIN, event: "PostToolUse", activity: "test", success: 1 },
      // A harness that reported nothing structured is not a failure.
      { ms: T0 + 2 * MIN, event: "PostToolUse", activity: "test", success: null },
    ]);
    const test = activitySummary("all", dbPath).runs.find((r) => r.activity === "test")!;
    expect(test.attempts).toBe(1);
    expect(test.pass_rate).toBe(1);
  });

  it("reports an empty summary rather than throwing on a store with no hooks", () => {
    const s = activitySummary("all", dbPath);
    expect(s).toMatchObject({ states: [], runs: [], sessions: 0, events: 0, from: null });
  });
});
