import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearConfigCache } from "@/lib/config";
import { clearWorkflowCache } from "@/lib/crew-workflows";
import { applyWorkflowSessionLinks, planWorkflowSessionLinks } from "@/lib/deliveries/workflow-links";
import { withStore } from "@/lib/store";
import { createFixtureDb, insertRunSnapshot, insertTerminal, runState } from "../../helpers/fixture-db";
import { tmpDir } from "../../helpers/tmp";
import { pr } from "./fixtures";

let tmp: { dir: string; cleanup: () => void };
let desk: string, events: string, store: string;
const SAVED = { config: process.env.BLACKBOX_CONFIG };

beforeEach(() => {
  tmp = tmpDir("workflow-links");
  desk = path.join(tmp.dir, "Skeleton Crew");
  fs.mkdirSync(desk);
  const cfg = path.join(tmp.dir, "config.yaml");
  fs.writeFileSync(cfg, `integrations:\n  skeleton_crew:\n    desktop_root: ${desk}\n`);
  process.env.BLACKBOX_CONFIG = cfg;
  clearConfigCache();
  clearWorkflowCache();
  events = createFixtureDb(desk);
  store = path.join(tmp.dir, "store.db");
});

afterEach(() => {
  process.env.BLACKBOX_CONFIG = SAVED.config;
  clearConfigCache();
  clearWorkflowCache();
  tmp.cleanup();
});

const ws = (name: string) => path.join(desk, "worktrees", "app", name);

function seedStore(sessions: { source: string; session_id: string; cwd: string }[], prNumbers = [7]): void {
  withStore((db) => {
    for (const n of prNumbers) {
      const s = pr(n);
      db.prepare("INSERT INTO deliveries VALUES (?,?,?,?,?,?,?)").run(s.id, s.repo_id, s.repo, s.number, s.updated_at, s.synced_at, JSON.stringify(s));
    }
    sessions.forEach((s, i) =>
      db
        .prepare("INSERT INTO usage_events (ts, source, lane, agent, model, session_id, cwd, dedup_key) VALUES (?,?,?,?,?,?,?,?)")
        .run("2026-11-28T00:00:00Z", s.source, "interactive", "claude-code", "m", s.session_id, s.cwd, `k${i}`),
    );
  }, store);
}

describe("planWorkflowSessionLinks", () => {
  it("links a run's sessions to the PR it opened: by recorded session id, else by its own workspace", () => {
    insertRunSnapshot(
      events,
      "run-1",
      runState("run-1", {
        repository: "Acme/App",
        executions: [{ node_id: "implementation", created_at: "2026-11-28T00:00:00Z", workspace_path: ws("workflow-impl"), result: { native_session_id: "claude-1" } }],
      }),
    );
    // Codex terminals carry no session id: the workspace is the evidence.
    insertTerminal(events, { id: "t-codex", kind: "workflow_agent", run_id: "run-1", workspace_path: ws("workflow-review") });
    // The task workspace is shared with the Captain: never enough on its own.
    insertTerminal(events, { id: "t-cap", kind: "agent", role: "captain", workspace_path: ws("task-1") });
    insertTerminal(events, { id: "t-wf", kind: "workflow_agent", run_id: "run-1", workspace_path: ws("task-1") });
    seedStore([
      { source: "claude", session_id: "claude-1", cwd: path.join(ws("workflow-impl"), "src") },
      { source: "codex", session_id: "codex-1", cwd: ws("workflow-review") },
      { source: "claude", session_id: "captain-1", cwd: ws("task-1") },
      { source: "claude", session_id: "mine", cwd: "/Users/k/Projects/app" },
    ]);

    const plan = planWorkflowSessionLinks({ eventsDbPath: events, storePath: store });
    expect(plan.links).toEqual([
      { kind: "session", source_key: JSON.stringify(["claude", "claude-1"]), delivery_id: "github:42:7" },
      { kind: "session", source_key: JSON.stringify(["codex", "codex-1"]), delivery_id: "github:42:7" },
    ]);
    expect(plan.summary).toMatchObject({ runs: 1, runs_with_pr: 1, runs_with_synced_pr: 1, links_new: 2 });

    expect(applyWorkflowSessionLinks(plan, store)).toBe(2);
    expect(planWorkflowSessionLinks({ eventsDbPath: events, storePath: store }).summary).toMatchObject({
      links_new: 0,
      links_existing: 2,
    });
  });

  it("never links a session two runs claim, a PR blackbox has not synced, or over an existing link", () => {
    insertRunSnapshot(events, "run-a", runState("run-a", { pr: 7, executions: [{ node_id: "implementation", result: { native_session_id: "shared" } }] }));
    insertRunSnapshot(events, "run-b", runState("run-b", { pr: 8, executions: [{ node_id: "implementation", result: { native_session_id: "shared" } }] }));
    insertRunSnapshot(events, "run-c", runState("run-c", { pr: 99, executions: [{ node_id: "implementation", result: { native_session_id: "unsynced" } }] }));
    insertRunSnapshot(events, "run-d", runState("run-d", { pr: 7, executions: [{ node_id: "implementation", result: { native_session_id: "taken" } }] }));
    seedStore(
      [
        { source: "claude", session_id: "shared", cwd: "/x" },
        { source: "claude", session_id: "unsynced", cwd: "/x" },
        { source: "claude", session_id: "taken", cwd: "/x" },
      ],
      [7, 8],
    );
    withStore(
      (db) => db.prepare("INSERT INTO delivery_links VALUES ('session', ?, 'github:42:8')").run(JSON.stringify(["claude", "taken"])),
      store,
    );

    const plan = planWorkflowSessionLinks({ eventsDbPath: events, storePath: store });
    expect(plan.links).toEqual([]);
    expect(plan.summary).toMatchObject({ sessions_ambiguous: 1, links_conflicting: 1, runs_with_synced_pr: 3 });
  });
});
