import { afterEach, beforeEach, describe, expect, it } from "vitest";
import path from "node:path";
import { tmpDir } from "../helpers/tmp";
import {
  IDLE_CAP_MS,
  activitySummary,
  localFirstPass,
  localFirstPassByArm,
  outcomeEraStart,
  runsByModel,
  stateIntervals,
  type ActivityEvent,
} from "@/lib/agent-activity";
import { insertAgentEvents, insertUsageEvents, withStore } from "@/lib/store";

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

  it("scores failures that arrived as PostToolUseFailure", () => {
    seed([
      { ms: T0, event: "PostToolUse", activity: "test", success: 1 },
      { ms: T0 + MIN, event: "PostToolUseFailure", activity: "test", success: 0 },
    ]);
    const test = activitySummary("all", dbPath).runs.find((r) => r.activity === "test")!;
    expect(test.attempts).toBe(2);
    expect(test.pass_rate).toBe(0.5);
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

describe("runsByModel", () => {
  /**
   * Hooks never say which model was driving — the harness does not put it in
   * the payload. The model has to come from the token telemetry of the same
   * session, and a session can switch models mid-flight, so attribution is
   * temporal: whichever model was last billed at or before the event.
   */
  function seedUsage(rows: { session: string; ts: string; model: string }[]): void {
    withStore((db) => {
      insertUsageEvents(
        db,
        rows.map((r, i) => ({
          ts: r.ts,
          source: "claude",
          lane: null,
          agent: "claude-code",
          model: r.model,
          session_id: r.session,
          project: null,
          input_tokens: 10,
          output_tokens: 10,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          reasoning_tokens: 0,
          cost_usd_reported: null,
          work_ref: null,
          raw_ref: null,
          dedup_key: `u-${i}`,
        })),
      );
    }, dbPath);
  }

  function seedRuns(
    rows: { session: string; ts: string; activity: string; success: boolean }[],
  ): void {
    withStore((db) => {
      insertAgentEvents(
        db,
        rows.map((r, i) => ({
          ts: r.ts,
          ms: Date.parse(r.ts),
          provider: "claude",
          session_id: r.session,
          agent_id: "main",
          event: "PostToolUse",
          tool: "Bash",
          state: r.success ? "success" : "failure",
          activity: r.activity,
          success: r.success,
          cwd: null,
          dedup_key: `a-${i}`,
        })),
      );
    }, dbPath);
  }

  it("credits each run to the model that was driving at that moment", () => {
    seedUsage([
      { session: "s1", ts: "2026-08-08T10:00:00Z", model: "claude-opus-5" },
      { session: "s1", ts: "2026-08-08T12:00:00Z", model: "claude-fable-5" },
    ]);
    seedRuns([
      { session: "s1", ts: "2026-08-08T11:00:00Z", activity: "test", success: false },
      { session: "s1", ts: "2026-08-08T13:00:00Z", activity: "test", success: true },
    ]);
    const { models } = runsByModel("all", dbPath);
    const opus = models.find((r) => r.model === "claude-opus-5")!;
    const fable = models.find((r) => r.model === "claude-fable-5")!;
    expect(opus.attempts).toBe(1);
    expect(opus.pass_rate).toBe(0);
    expect(fable.pass_rate).toBe(1);
  });

  it("attributes a run that fired before the first billed token", () => {
    // SessionStart and the opening tool calls precede the first API response.
    seedUsage([{ session: "s1", ts: "2026-08-08T12:00:00Z", model: "claude-opus-5" }]);
    seedRuns([{ session: "s1", ts: "2026-08-08T11:00:00Z", activity: "build", success: true }]);
    const { models } = runsByModel("all", dbPath);
    expect(models).toHaveLength(1);
    expect(models[0]).toMatchObject({ model: "claude-opus-5", activity: "build", attempts: 1 });
  });

  it("never guesses a model for a session with no telemetry", () => {
    seedRuns([{ session: "orphan", ts: "2026-08-08T11:00:00Z", activity: "test", success: true }]);
    const { models, unattributed } = runsByModel("all", dbPath);
    expect(models).toHaveLength(0);
    expect(unattributed).toBe(1);
  });

  it("reports how many runs it could not attribute", () => {
    seedUsage([{ session: "s1", ts: "2026-08-08T10:00:00Z", model: "claude-opus-5" }]);
    seedRuns([
      { session: "s1", ts: "2026-08-08T11:00:00Z", activity: "test", success: true },
      { session: "orphan", ts: "2026-08-08T11:00:00Z", activity: "test", success: false },
    ]);
    const { models, unattributed } = runsByModel("all", dbPath);
    expect(models[0].attempts).toBe(1);
    // Coverage travels beside the rows, the way costCurve reports it.
    expect(unattributed).toBe(1);
  });

  it("counts a failure that arrived as PostToolUseFailure", () => {
    // The bias this guards: Claude Code sends PostToolUseFailure instead of
    // PostToolUse on failure, so scoring only PostToolUse hid every failed
    // run and every model scored 100%.
    seedUsage([{ session: "s1", ts: "2026-08-08T10:00:00Z", model: "claude-opus-5" }]);
    withStore((db) => {
      insertAgentEvents(db, [
        {
          ts: "2026-08-08T11:00:00Z",
          ms: Date.parse("2026-08-08T11:00:00Z"),
          provider: "claude",
          session_id: "s1",
          agent_id: "main",
          event: "PostToolUse",
          tool: "Bash",
          state: "success",
          activity: "test",
          success: true,
          cwd: null,
          dedup_key: "pass-1",
        },
        {
          ts: "2026-08-08T11:05:00Z",
          ms: Date.parse("2026-08-08T11:05:00Z"),
          provider: "claude",
          session_id: "s1",
          agent_id: "main",
          event: "PostToolUseFailure",
          tool: "Bash",
          state: "failure",
          activity: "test",
          success: false,
          cwd: null,
          dedup_key: "fail-1",
        },
      ]);
    }, dbPath);
    const row = runsByModel("all", dbPath).models.find((m) => m.activity === "test")!;
    expect(row.attempts).toBe(2);
    expect(row.pass_rate).toBe(0.5);
  });

  it("flags a run whose model was ambiguous at that moment", () => {
    // Subagents are the reason this matters: Claude Code puts a distinct
    // agent_id only on SubagentStop, never on the subagent's own tool calls,
    // so a haiku subagent running tests inside an opus session is
    // indistinguishable from the parent. When two models are billed around
    // the same instant, the attribution is a guess and says so.
    seedUsage([
      { session: "s1", ts: "2026-08-08T11:00:00Z", model: "claude-opus-5" },
      { session: "s1", ts: "2026-08-08T11:00:30Z", model: "claude-haiku-4-5-20251001" },
    ]);
    seedRuns([{ session: "s1", ts: "2026-08-08T11:01:00Z", activity: "test", success: true }]);
    const res = runsByModel("all", dbPath);
    expect(res.ambiguous).toBe(1);
    expect(res.models[0].attempts).toBe(1); // still counted, just disclosed
  });

  it("does not cry ambiguity when a session merely switched models earlier", () => {
    seedUsage([
      { session: "s1", ts: "2026-08-08T09:00:00Z", model: "claude-opus-5" },
      { session: "s1", ts: "2026-08-08T15:00:00Z", model: "claude-haiku-4-5-20251001" },
    ]);
    seedRuns([{ session: "s1", ts: "2026-08-08T09:01:00Z", activity: "test", success: true }]);
    const res = runsByModel("all", dbPath);
    expect(res.ambiguous).toBe(0);
    expect(res.models[0].model).toBe("claude-opus-5");
  });

  it("counts distinct sessions behind each model's rate", () => {
    seedUsage([
      { session: "s1", ts: "2026-08-08T10:00:00Z", model: "claude-opus-5" },
      { session: "s2", ts: "2026-08-08T10:00:00Z", model: "claude-opus-5" },
    ]);
    seedRuns([
      { session: "s1", ts: "2026-08-08T11:00:00Z", activity: "test", success: true },
      { session: "s2", ts: "2026-08-08T11:00:00Z", activity: "test", success: true },
      { session: "s2", ts: "2026-08-08T11:30:00Z", activity: "test", success: false },
    ]);
    const row = runsByModel("all", dbPath).models[0];
    expect(row.attempts).toBe(3);
    expect(row.sessions).toBe(2);
  });
});

describe("localFirstPass", () => {
  /**
   * The metric only means anything over data collected by an emitter that
   * actually records failures. Ours did not, for the first sixteen minutes
   * of its life, and those runs would read as a flawless 100%.
   */
  function seedUsage(session: string, ts: string, model: string, i: number): void {
    withStore((db) => {
      insertUsageEvents(db, [
        {
          ts,
          source: "claude",
          lane: null,
          agent: "claude-code",
          model,
          session_id: session,
          project: null,
          input_tokens: 10,
          output_tokens: 10,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          reasoning_tokens: 0,
          cost_usd_reported: null,
          work_ref: null,
          raw_ref: null,
          dedup_key: `fp-u-${i}`,
        },
      ]);
    }, dbPath);
  }

  let n = 0;
  function run(
    ts: string,
    activity: "test" | "build",
    success: boolean | null,
    event = "PostToolUse",
    session = "s1",
  ): void {
    n += 1;
    withStore((db) => {
      insertAgentEvents(db, [
        {
          ts,
          ms: Date.parse(ts),
          provider: "claude",
          session_id: session,
          agent_id: "main",
          event,
          tool: "Bash",
          state: success ? "success" : "failure",
          activity,
          success,
          cwd: null,
          dedup_key: `fp-a-${n}`,
        },
      ]);
    }, dbPath);
  }

  it("derives the era from the first failure that carried an outcome", () => {
    run("2026-08-09T04:55:00Z", "test", null, "PostToolUseFailure");
    run("2026-08-09T05:08:14Z", "test", false, "PostToolUseFailure");
    expect(outcomeEraStart(dbPath)).toBe("2026-08-09T05:08:14Z");
  });

  it("is null before any failure has ever been recorded with an outcome", () => {
    run("2026-08-09T04:55:00Z", "test", true);
    expect(outcomeEraStart(dbPath)).toBeNull();
  });

  it("excludes runs from before failures were recorded, and says how many", () => {
    seedUsage("s1", "2026-08-09T04:00:00Z", "claude-opus-5", 1);
    // Blind era: three passes, and a failure the emitter could not score.
    run("2026-08-09T04:56:00Z", "test", true);
    run("2026-08-09T04:57:00Z", "test", true);
    run("2026-08-09T04:58:00Z", "test", true);
    run("2026-08-09T04:59:00Z", "test", null, "PostToolUseFailure");
    // Trustworthy era opens here.
    run("2026-08-09T05:08:14Z", "test", false, "PostToolUseFailure");
    for (let i = 0; i < 4; i++) run(`2026-08-09T06:0${i}:00Z`, "test", true);

    const r = localFirstPass("all", dbPath, 5);
    expect(r.from).toBe("2026-08-09T05:08:14Z");
    expect(r.excluded).toBe(3); // the blind era's three scored passes
    const m = r.models.find((x) => x.model === "claude-opus-5")!;
    expect(m.attempts).toBe(5); // 4 passes + 1 real failure
    expect(m.passed).toBe(4);
    expect(m.rate).toBeCloseTo(0.8, 4);
  });

  it("pools test and build — both answer 'did what it just wrote run'", () => {
    seedUsage("s1", "2026-08-09T05:00:00Z", "claude-opus-5", 1);
    run("2026-08-09T05:08:14Z", "test", false, "PostToolUseFailure");
    run("2026-08-09T06:00:00Z", "test", true);
    run("2026-08-09T06:01:00Z", "build", true);
    run("2026-08-09T06:02:00Z", "build", true);
    run("2026-08-09T06:03:00Z", "build", true);
    const m = localFirstPass("all", dbPath, 5).models[0];
    expect(m.attempts).toBe(5);
    expect(m.rate).toBeCloseTo(0.8, 4);
  });

  it("hides models with too little evidence to rank", () => {
    seedUsage("s1", "2026-08-09T05:00:00Z", "claude-opus-5", 1);
    run("2026-08-09T05:08:14Z", "test", false, "PostToolUseFailure");
    run("2026-08-09T06:00:00Z", "test", true);
    const r = localFirstPass("all", dbPath, 5);
    expect(r.models).toHaveLength(0);
    expect(r.belowFloor).toBe(1);
  });

  it("flags that no failure has been seen, so a perfect score is unproven", () => {
    seedUsage("s1", "2026-08-09T05:00:00Z", "claude-opus-5", 1);
    for (let i = 0; i < 6; i++) run(`2026-08-09T06:0${i}:00Z`, "test", true);
    const r = localFirstPass("all", dbPath, 5);
    expect(r.failuresObserved).toBe(false);
    expect(r.models[0].rate).toBe(1);
  });
});

describe("localFirstPassByArm", () => {
  it("splits a model by requested effort and keeps effortless harnesses whole", () => {
    // Only this axis can carry effort: the pipeline's CI gates record none.
    withStore((db) => {
      insertUsageEvents(db, [
        {
          ts: "2026-08-09T05:00:00Z", source: "codex", lane: null, agent: "codex",
          model: "gpt-5.6-luna", session_id: "hi", project: null, input_tokens: 10,
          output_tokens: 10, cache_read_tokens: 0, cache_write_tokens: 0,
          reasoning_tokens: 0, cost_usd_reported: null, work_ref: null, raw_ref: null,
          requested_effort: "xhigh", dedup_key: "arm-u1",
        },
        {
          ts: "2026-08-09T05:00:00Z", source: "codex", lane: null, agent: "codex",
          model: "gpt-5.6-luna", session_id: "lo", project: null, input_tokens: 10,
          output_tokens: 10, cache_read_tokens: 0, cache_write_tokens: 0,
          reasoning_tokens: 0, cost_usd_reported: null, work_ref: null, raw_ref: null,
          requested_effort: "low", dedup_key: "arm-u2",
        },
        {
          ts: "2026-08-09T05:00:00Z", source: "claude", lane: null, agent: "claude-code",
          model: "claude-opus-5", session_id: "cc", project: null, input_tokens: 10,
          output_tokens: 10, cache_read_tokens: 0, cache_write_tokens: 0,
          reasoning_tokens: 0, cost_usd_reported: null, work_ref: null, raw_ref: null,
          dedup_key: "arm-u3",
        },
      ]);
      const mk = (session: string, i: number, ok: boolean) => ({
        ts: "2026-08-09T06:00:00Z", ms: Date.parse("2026-08-09T06:00:00Z"),
        provider: "codex", session_id: session, agent_id: "main",
        event: "PostToolUse", tool: "Bash", state: ok ? "success" : "failure",
        activity: "test", success: ok, cwd: null, dedup_key: `arm-a-${session}-${i}`,
      });
      // The era opens with a recorded failure, as production did.
      insertAgentEvents(db, [
        { ...mk("hi", 0, false), event: "PostToolUseFailure", ts: "2026-08-09T05:08:14Z" },
        ...Array.from({ length: 6 }, (_, i) => mk("hi", i + 1, true)),
        ...Array.from({ length: 5 }, (_, i) => mk("lo", i, false)),
        ...Array.from({ length: 5 }, (_, i) => mk("cc", i, true)),
      ]);
    }, dbPath);

    const arms = localFirstPassByArm("all", dbPath, 5).models;
    const hi = arms.find((a) => a.effort === "xhigh")!;
    const lo = arms.find((a) => a.effort === "low")!;
    const cc = arms.find((a) => a.model === "claude-opus-5")!;

    expect(hi.model).toBe("gpt-5.6-luna");
    expect(lo.model).toBe("gpt-5.6-luna");
    expect(hi.rate).toBeGreaterThan(lo.rate);
    // A harness that reports no effort is one arm, not dropped.
    expect(cc.effort).toBe("—");
  });
});
