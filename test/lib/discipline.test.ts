import { afterEach, beforeEach, describe, expect, it } from "vitest";
import path from "node:path";
import { tmpDir } from "../helpers/tmp";
import { createFixtureDb, insertEvent, insertExecution } from "../helpers/fixture-db";
import {
  coverageMatrix,
  editsRows,
  editsTrendByModel,
  editsTrendByRepo,
  outcomeRows,
  reasoningByEffort,
  thinkingPoints,
} from "@/lib/discipline";
import { insertUsageEvents, upsertSessionBehavior, withStore, type UsageEventRow } from "@/lib/store";

let tmp: { dir: string; cleanup: () => void };
let dbPath: string;

beforeEach(() => {
  tmp = tmpDir("discipline");
  dbPath = path.join(tmp.dir, "store.db");
});

afterEach(() => tmp.cleanup());

const nowIso = () => new Date().toISOString();

function event(dedup: string, extra: Partial<UsageEventRow> = {}): UsageEventRow {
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
      event("t1", { requested_effort: "high", reasoning_tokens: 2, output_tokens: 98 }),
      event("t2", { requested_effort: "xhigh", reasoning_tokens: 3, output_tokens: 97 }),
      event("t3", { requested_effort: "xhigh", reasoning_tokens: 1, output_tokens: 99 }),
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
    seed([event("n1", { requested_effort: null, reasoning_tokens: 10, output_tokens: 90 })]);
    const { cols, rows } = reasoningByEffort(30, dbPath);
    expect(cols).toEqual(["unspecified", "low", "medium", "high", "xhigh"]);
    expect(rows[0].cells[0].n).toBe(1);
    expect(rows[0].cells[0].share).toBeCloseTo(0.1, 3);
  });

  it("window excludes old events", () => {
    seed([event("old", { ts: "2020-01-01T00:00:00Z", requested_effort: "high" })]);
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
    expect(rows[0]).toMatchObject({ model: "claude-fable-5", source: "claude", n: 24 });
    expect(rows[0].pct).toBeCloseTo(12.5, 3);
  });
});

describe("outcomeRows", () => {
  it("delegates to qualityByModel, reporting rework as a rate over gates run", () => {
    const eventsPath = createFixtureDb(tmp.dir);
    // Model and review come from node_executions (crew's durable projection);
    // CI is still an event. The old cost_synced path crew deprecated covered
    // ~3% of the fleet.
    insertExecution(eventsPath, { node_id: "implementing", model: "gpt-5.5" });
    insertExecution(eventsPath, { node_id: "local_review", exit_status: "pass" });
    insertExecution(eventsPath, { node_id: "local_review", exit_status: "hold" });
    insertEvent(eventsPath, { event_type: "ci_passed" });

    const rows = outcomeRows(30, eventsPath);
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

  it("degrades to empty when events.db is absent", () => {
    expect(outcomeRows(30, path.join(tmp.dir, "missing.db"))).toEqual([]);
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

describe("editsTrendByRepo", () => {
  it("joins by session_id only (crew-attributed sessions included) and buckets weekly with markers", () => {
    const t = tmpDir("edits-trend");
    const db = path.join(t.dir, "store.db");
    withStore((s) => {
      const ev = (session: string, source: string, project: string, i: number): UsageEventRow => ({
        dedup_key: `${session}-${i}`,
        source,
        agent: "claude-code",
        model: "claude-test",
        session_id: session,
        project,
        ts: "2026-07-06T10:00:00Z",
        // repos are keyed by canonical tag, not by the directory basename
        tags: [project],
      });
      // interactive session in repo-a
      insertUsageEvents(s, [ev("s-int", "claude", "repo-a", 1)]);
      // crew session: usage_events.source is skeleton-crew, behavior row says claude
      insertUsageEvents(s, [ev("s-crew", "skeleton-crew", "repo-a", 1)]);
      // codex behavior rows must be excluded
      insertUsageEvents(s, [ev("s-codex", "codex", "repo-a", 1)]);

      const behavior = (session: string, source: string, session_at: string, total: number, wo: number) =>
        upsertSessionBehavior(s, {
          source,
          session_id: session,
          model: "claude-test",
          session_at,
          turns: 1,
          tool_calls: total,
          edits_total: total,
          edits_wo_read: wo,
          file: `/tmp/${session}.jsonl`,
        });
      behavior("s-int", "claude", "2026-07-06T12:00:00Z", 20, 10); // week of 2026-07-06 (Mon)
      behavior("s-crew", "claude", "2026-07-14T12:00:00Z", 20, 2); // week of 2026-07-13
      behavior("s-codex", "codex", "2026-07-06T12:00:00Z", 50, 50);

      s.prepare(
        "INSERT INTO repo_events (repo, kind, ref, at) VALUES ('repo-a', 'rules-promoted', 'repo-a@abc', '2026-07-10T00:00:00Z')",
      ).run();
    }, db);

    const trend = editsTrendByRepo("all", db);
    expect(trend).toHaveLength(1);
    const repoA = trend[0];
    expect(repoA.repo).toBe("repo-a");
    // two weekly buckets: 50% before the marker, 10% after
    expect(repoA.weeks).toEqual([
      { week: "2026-07-06", pct: 50, n: 20 },
      { week: "2026-07-13", pct: 10, n: 20 },
    ]);
    expect(repoA.events).toEqual([{ at: "2026-07-10T00:00:00Z", ref: "repo-a@abc" }]);
    t.cleanup();
  });

  // Helper: a repo with `weeks` worth of behavior, one session per week.
  function trendFixture(
    db: string,
    repoTag: string,
    weeks: { session_at: string; total: number; wo: number }[],
    opts: { tags?: string[] } = {},
  ): void {
    withStore((s) => {
      weeks.forEach((w, i) => {
        const session = `${repoTag}-s${i}`;
        insertUsageEvents(s, [
          {
            dedup_key: `${session}-e`,
            source: "claude",
            agent: "claude-code",
            model: "claude-test",
            session_id: session,
            project: repoTag,
            ts: w.session_at,
            tags: opts.tags ?? [repoTag],
          },
        ]);
        upsertSessionBehavior(s, {
          source: "claude",
          session_id: session,
          model: "claude-test",
          session_at: w.session_at,
          turns: 1,
          tool_calls: w.total,
          edits_total: w.total,
          edits_wo_read: w.wo,
          file: `/tmp/${session}.jsonl`,
        });
      });
    }, db);
  }

  it("drops weeks with no edits instead of plotting them as 0%", () => {
    const t = tmpDir("edits-trend-zero");
    const db = path.join(t.dir, "store.db");
    // A week where Claude ran but edited nothing is NOT perfect discipline.
    trendFixture(db, "repo-z", [
      { session_at: "2026-07-06T12:00:00Z", total: 100, wo: 40 },
      { session_at: "2026-07-13T12:00:00Z", total: 0, wo: 0 },
      { session_at: "2026-07-20T12:00:00Z", total: 100, wo: 60 },
    ]);
    const weeks = editsTrendByRepo("all", db)[0].weeks;
    expect(weeks.map((w) => w.week)).toEqual(["2026-07-06", "2026-07-20"]);
    expect(weeks.every((w) => w.n > 0)).toBe(true);
    t.cleanup();
  });

  it("drops individual weeks below the per-point minimum", () => {
    const t = tmpDir("edits-trend-thin");
    const db = path.join(t.dir, "store.db");
    // n=1 yields a 0%/100% coin flip; it must not be plotted next to n=500.
    trendFixture(db, "repo-t", [
      { session_at: "2026-07-06T12:00:00Z", total: 500, wo: 200 },
      { session_at: "2026-07-13T12:00:00Z", total: 1, wo: 1 },
      { session_at: "2026-07-20T12:00:00Z", total: 500, wo: 300 },
    ]);
    const weeks = editsTrendByRepo("all", db)[0].weeks;
    expect(weeks.map((w) => w.week)).toEqual(["2026-07-06", "2026-07-20"]);
    expect(weeks.some((w) => w.pct === 100)).toBe(false);
    t.cleanup();
  });

  it("keys repos by canonical tag so promotion markers match", () => {
    const t = tmpDir("edits-trend-slug");
    const db = path.join(t.dir, "store.db");
    // usage_events.project is the DIRECTORY basename ("OBD2"); repo_events
    // uses the canonical tag ("obd2-android"). Keying on project silently
    // loses the marker.
    withStore((s) => {
      insertUsageEvents(s, [
        {
          dedup_key: "o-e",
          source: "claude",
          agent: "claude-code",
          model: "claude-test",
          session_id: "o-s",
          project: "OBD2",
          ts: "2026-07-06T10:00:00Z",
          tags: ["interactive", "obd2-android"],
        },
      ]);
      upsertSessionBehavior(s, {
        source: "claude",
        session_id: "o-s",
        model: "claude-test",
        session_at: "2026-07-06T12:00:00Z",
        turns: 1,
        tool_calls: 100,
        edits_total: 100,
        edits_wo_read: 40,
        file: "/tmp/o.jsonl",
      });
      s.prepare(
        "INSERT INTO repo_events (repo, kind, ref, at) VALUES ('obd2-android','rules-promoted','obd2-android@f150','2026-07-10T00:00:00Z')",
      ).run();
    }, db);

    const [row] = editsTrendByRepo("all", db);
    expect(row.repo).toBe("obd2-android");
    expect(row.events).toHaveLength(1);
    t.cleanup();
  });

  it("attributes a worktree session to its parent repo, not the worktree name", () => {
    const t = tmpDir("edits-trend-worktree");
    const db = path.join(t.dir, "store.db");
    // ~/StudioProjects/OBD2/.claude/worktrees/perf-followup is OBD2 work;
    // project=perf-followup would mint a phantom repo. The ingest already
    // resolved the correct tag — use it.
    trendFixture(
      db,
      "perf-followup",
      [
        { session_at: "2026-07-06T12:00:00Z", total: 200, wo: 80 },
        { session_at: "2026-07-13T12:00:00Z", total: 200, wo: 90 },
      ],
      { tags: ["interactive", "obd2-android"] },
    );
    const trend = editsTrendByRepo("all", db);
    expect(trend.map((r) => r.repo)).toEqual(["obd2-android"]);
    t.cleanup();
  });

  it("editsTrendByModel holds the model constant so mix shifts can't fake a trend", () => {
    const t = tmpDir("edits-trend-model");
    const db = path.join(t.dir, "store.db");
    withStore((s) => {
      // Two models, each FLAT over time, but the mix swings hard toward the
      // worse one. By repo this reads as a sharp upward "ratchet"; by model
      // both lines are level, which is the truth.
      const add = (model: string, wk: string, total: number, wo: number, i: number) => {
        const session = `${model}-${i}`;
        insertUsageEvents(s, [
          {
            dedup_key: `${session}-e`,
            source: "claude",
            agent: "claude-code",
            model,
            session_id: session,
            ts: wk + "T10:00:00Z",
            tags: ["repo-m"],
          },
        ]);
        upsertSessionBehavior(s, {
          source: "claude",
          session_id: session,
          model,
          session_at: wk + "T12:00:00Z",
          turns: 1,
          tool_calls: total,
          edits_total: total,
          edits_wo_read: wo,
          file: `/tmp/${session}.jsonl`,
        });
      };
      // week 1: mostly the 20% model. week 2: mostly the 60% model.
      add("good-model", "2026-07-06", 800, 160, 1);
      add("bad-model", "2026-07-06", 200, 120, 2);
      add("good-model", "2026-07-13", 200, 40, 3);
      add("bad-model", "2026-07-13", 800, 480, 4);
    }, db);

    const byRepo = editsTrendByRepo("all", db)[0].weeks.map((w) => Math.round(w.pct));
    expect(byRepo).toEqual([28, 52]); // looks like a steep regression

    const byModel = editsTrendByModel("all", db);
    const good = byModel.find((m) => m.model === "good-model");
    const bad = byModel.find((m) => m.model === "bad-model");
    expect(good?.weeks.map((w) => Math.round(w.pct))).toEqual([20, 20]);
    expect(bad?.weeks.map((w) => Math.round(w.pct))).toEqual([60, 60]);
    t.cleanup();
  });

  it("editsTrendByModel applies the same per-week floor and carries markers once", () => {
    const t = tmpDir("edits-trend-model-floor");
    const db = path.join(t.dir, "store.db");
    withStore((s) => {
      const add = (wk: string, total: number, wo: number, i: number) => {
        const session = `m${i}`;
        insertUsageEvents(s, [
          {
            dedup_key: `${session}-e`,
            source: "claude",
            agent: "claude-code",
            model: "m1",
            session_id: session,
            ts: wk + "T10:00:00Z",
            tags: ["repo-m"],
          },
        ]);
        upsertSessionBehavior(s, {
          source: "claude",
          session_id: session,
          model: "m1",
          session_at: wk + "T12:00:00Z",
          turns: 1,
          tool_calls: total,
          edits_total: total,
          edits_wo_read: wo,
          file: `/tmp/${session}.jsonl`,
        });
      };
      add("2026-07-06", 500, 200, 1);
      add("2026-07-13", 1, 1, 2); // below the floor
      add("2026-07-20", 500, 300, 3);
      // every repo was promoted the same day — the marker must appear once
      s.prepare(
        "INSERT INTO repo_events (repo,kind,ref,at) VALUES ('a','rules-promoted','a@1','2026-07-10T00:00:00Z')",
      ).run();
      s.prepare(
        "INSERT INTO repo_events (repo,kind,ref,at) VALUES ('b','rules-promoted','b@2','2026-07-10T09:00:00Z')",
      ).run();
    }, db);

    const [m] = editsTrendByModel("all", db);
    expect(m.weeks.map((w) => w.week)).toEqual(["2026-07-06", "2026-07-20"]);
    expect(m.events).toHaveLength(1);
    expect(m.events[0].at).toBe("2026-07-10T00:00:00Z");
    t.cleanup();
  });

  it("prefers the repo tag over the pipeline mode tag", () => {
    const t = tmpDir("edits-trend-mode");
    const db = path.join(t.dir, "store.db");
    // A crew session on billfold carries ["skeleton-crew", "billfold-backend"].
    // Keying on the mode tag would pile every pipeline session into one repo.
    trendFixture(
      db,
      "bf",
      [
        { session_at: "2026-07-06T12:00:00Z", total: 300, wo: 100 },
        { session_at: "2026-07-13T12:00:00Z", total: 300, wo: 150 },
      ],
      { tags: ["skeleton-crew", "billfold-backend"] },
    );
    expect(editsTrendByRepo("all", db).map((r) => r.repo)).toEqual(["billfold-backend"]);
    t.cleanup();
  });
});
