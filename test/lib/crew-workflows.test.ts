import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearConfigCache } from "@/lib/config";
import {
  clearWorkflowCache,
  desktopPlacement,
  workflowRuns,
  workflowTerminals,
} from "@/lib/crew-workflows";
import { createFixtureDb, insertRunSnapshot, insertTerminal, runState } from "../helpers/fixture-db";
import { tmpDir } from "../helpers/tmp";

let tmp: { dir: string; cleanup: () => void };
let desk: string;
let events: string;
const SAVED = { config: process.env.BLACKBOX_CONFIG, events: process.env.BLACKBOX_EVENTS_DB };

beforeEach(() => {
  tmp = tmpDir("crew-workflows");
  desk = path.join(tmp.dir, "Skeleton Crew");
  fs.mkdirSync(desk);
  const cfg = path.join(tmp.dir, "config.yaml");
  fs.writeFileSync(cfg, `integrations:\n  skeleton_crew:\n    desktop_root: ${desk}\n`);
  process.env.BLACKBOX_CONFIG = cfg;
  events = createFixtureDb(desk);
  process.env.BLACKBOX_EVENTS_DB = events;
  clearConfigCache();
  clearWorkflowCache();
});

afterEach(() => {
  process.env.BLACKBOX_CONFIG = SAVED.config;
  process.env.BLACKBOX_EVENTS_DB = SAVED.events;
  clearConfigCache();
  clearWorkflowCache();
  tmp.cleanup();
});

const ws = (dir: string, name: string) => path.join(desk, "worktrees", dir, name);

describe("workflowTerminals", () => {
  it("folds a terminal's saves so a later save cannot erase an earlier outcome", () => {
    const base = { id: "crew-wf-1", kind: "workflow_agent", run_id: "run-1", node_id: "review" };
    insertTerminal(events, { ...base, status: "running" });
    insertTerminal(events, { ...base, status: "completed", outcome: "passed" });
    // The final save (exited) omits the outcome the completed save carried.
    insertTerminal(events, { ...base, status: "exited", selection: { agent: "codex", model: "gpt-6" } });

    expect(workflowTerminals(events)).toEqual([
      expect.objectContaining({ id: "crew-wf-1", status: "exited", outcome: "passed", agent: "codex", model: "gpt-6" }),
    ]);
  });

  it("degrades to empty when the store is absent", () => {
    expect(workflowTerminals(path.join(tmp.dir, "missing.db"))).toEqual([]);
  });
});

describe("workflowRuns", () => {
  it("reads PR and merge evidence from the latest snapshot only", () => {
    insertRunSnapshot(events, "run-1", runState("run-1", { pr: 5 }));
    insertRunSnapshot(
      events,
      "run-1",
      runState("run-1", { repo_id: "billfold-ios", repository: "Acme/billfold-ios", pr: 56, merged: true, merged_at: "2026-11-28T23:12:16Z" }),
    );

    const [run] = workflowRuns(events);
    expect(run).toMatchObject({
      run_id: "run-1",
      repo_id: "billfold-ios",
      status: "completed",
      ci: "passed",
      pull_request: { number: 56, repository: "Acme/billfold-ios", head_sha: "a".repeat(40) },
      // The merge receipt carries no pr_number of its own: the
      // merged-outside-run receipt's number is used.
      merge: { pr_number: 56, commit_sha: "b".repeat(40), merged_at: "2026-11-28T23:12:16Z" },
    });
    expect(run.reviews).toEqual([{ node_id: "review", iteration: 1, decision: "passed" }]);
    expect(run.executions[0]).toMatchObject({ node_id: "implementation", model: "claude-opus-5-5", native_session_id: "s-impl" });
  });

  it("a merged flag without a valid merge commit is not a merge, and an open PR is not merged", () => {
    const state = runState("run-2", { merged: true });
    (state.nodes as Record<string, { outputs: Record<string, unknown> }>).delivery.outputs.merge_commit_sha = "nil";
    insertRunSnapshot(events, "run-2", state);
    insertRunSnapshot(events, "run-3", runState("run-3"));

    const runs = new Map(workflowRuns(events).map((r) => [r.run_id, r]));
    expect(runs.get("run-2")?.merge).toBeNull();
    expect(runs.get("run-3")?.merge).toBeNull();
    expect(runs.get("run-3")?.pull_request?.number).toBe(7);
  });
});

describe("desktopPlacement", () => {
  it("places workflow agents as pipeline work on their run and repo", () => {
    insertTerminal(events, {
      id: "t1",
      kind: "workflow_agent",
      run_id: "run-9",
      repo_id: "billfold-ios",
      workspace_path: ws("billFold", "workflow-abc"),
    });
    expect(desktopPlacement(path.join(ws("billFold", "workflow-abc"), "src"), null, events)).toEqual({
      lane: "pipeline",
      run_id: "run-9",
      repo_id: "billfold-ios",
      dir: "billFold",
    });
  });

  it("tells a task's Captain from the workflow agents sharing its workspace by session", () => {
    const shared = ws("pitwall", "task-123");
    insertTerminal(events, {
      id: "captain",
      kind: "agent",
      role: "captain",
      repo_id: "pitwall",
      model_session_id: "cap-session",
      workspace_path: shared,
    });
    insertTerminal(events, {
      id: "wf",
      kind: "workflow_agent",
      run_id: "run-1",
      repo_id: "pitwall",
      model_session_id: "wf-session",
      workspace_path: shared,
    });

    expect(desktopPlacement(shared, "wf-session", events)).toMatchObject({ lane: "pipeline", run_id: "run-1" });
    expect(desktopPlacement(shared, "cap-session", events)).toMatchObject({ lane: "oversight", run_id: null });
    // Unknown session in the Captain's workspace: the Captain's.
    expect(desktopPlacement(shared, "other", events)).toMatchObject({ lane: "oversight" });
  });

  it("falls back to the workspace name, and places agents/ as oversight", () => {
    expect(desktopPlacement(ws("TrackLite", "workflow-zzz"), null, events)).toMatchObject({
      lane: "pipeline",
      run_id: null,
      dir: "TrackLite",
    });
    expect(desktopPlacement(ws("TrackLite", "task-zzz"), null, events)).toMatchObject({ lane: "oversight" });
    expect(desktopPlacement(path.join(desk, "agents", "workflow-diag"), null, events)).toMatchObject({
      lane: "oversight",
    });
  });

  it("ignores paths outside the desktop profile", () => {
    expect(desktopPlacement("/Users/k/.skeleton-crew/worktrees/x/y", null, events)).toBeNull();
    expect(desktopPlacement(path.join(desk, "design-inputs", "x"), null, events)).toBeNull();
  });
});
