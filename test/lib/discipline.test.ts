import { afterEach, beforeEach, describe, expect, it } from "vitest";
import path from "node:path";
import { tmpDir } from "../helpers/tmp";
import { createFixtureDb, insertEvent } from "../helpers/fixture-db";
import {
  coverageMatrix,
  editsRows,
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
        last_ts: nowIso(),
        edits_total: 16,
        edits_wo_read: 2,
      });
      upsertSessionBehavior(db, {
        source: "claude",
        session_id: "s2",
        model: "claude-fable-5",
        last_ts: nowIso(),
        edits_total: 8,
        edits_wo_read: 1,
      });
      upsertSessionBehavior(db, {
        source: "claude",
        session_id: "s3",
        model: "claude-fable-5",
        last_ts: "2020-01-01T00:00:00Z",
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
  it("delegates to qualityByModel with rework = review_fail + ci_fail", () => {
    const eventsPath = createFixtureDb(tmp.dir);
    insertEvent(eventsPath, {
      event_type: "cost_synced",
      node_id: "implementing",
      payload: { model: "gpt-5.5" },
    });
    insertEvent(eventsPath, { event_type: "exit_contract_pass", node_id: "local_review" });
    insertEvent(eventsPath, { event_type: "exit_contract_fail", node_id: "local_review" });
    insertEvent(eventsPath, { event_type: "ci_passed" });

    const rows = outcomeRows(30, eventsPath);
    expect(rows).toEqual([
      { model: "gpt-5.5", review_pass_rate: 0.5, ci_pass_rate: 1, rework: 1 },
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
      });
      // interactive session in repo-a
      insertUsageEvents(s, [ev("s-int", "claude", "repo-a", 1)]);
      // crew session: usage_events.source is skeleton-crew, behavior row says claude
      insertUsageEvents(s, [ev("s-crew", "skeleton-crew", "repo-a", 1)]);
      // codex behavior rows must be excluded
      insertUsageEvents(s, [ev("s-codex", "codex", "repo-a", 1)]);

      const behavior = (session: string, source: string, last_ts: string, total: number, wo: number) =>
        upsertSessionBehavior(s, {
          source,
          session_id: session,
          model: "claude-test",
          last_ts,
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
});
