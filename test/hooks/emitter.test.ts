import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { tmpDir } from "../helpers/tmp";

/**
 * The hook emitter runs as a separate python3 process on every Claude Code /
 * Codex hook event, so it is tested the way it actually runs: fixture JSON on
 * stdin, assertions on the JSONL line it appends. No Python test runner —
 * these are the same vitest suite as everything else.
 */

const EMITTER = path.join(__dirname, "..", "..", "hooks", "blackbox_hook.py");

let tmp: { dir: string; cleanup: () => void };
let out: string;

beforeEach(() => {
  tmp = tmpDir("hook-emitter");
  out = path.join(tmp.dir, "agent-events.jsonl");
});

afterEach(() => tmp.cleanup());

interface Line {
  v: number;
  id: string;
  provider: string;
  session_id: string;
  agent_id: string;
  event: string;
  tool?: string;
  state?: string;
  activity?: string;
  success?: boolean;
  cwd?: string;
  ms: number;
  ts: string;
}

/** Run the emitter with `payload` on stdin; return every line written so far. */
function emit(payload: unknown, provider = "claude"): Line[] {
  const res = spawnSync("python3", [EMITTER, "--provider", provider, "--out", out], {
    input: JSON.stringify(payload),
    encoding: "utf8",
  });
  // Fail-open is the whole safety contract: never a non-zero exit, never
  // stderr noise in the agent's terminal, whatever the input.
  expect(res.status).toBe(0);
  expect(res.stderr).toBe("");
  if (!fs.existsSync(out)) return [];
  return fs
    .readFileSync(out, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as Line);
}

/** Run the emitter and return the single line THIS call appended. */
function one(payload: unknown, provider = "claude"): Line {
  const before = fs.existsSync(out) ? fs.readFileSync(out, "utf8").split("\n").filter(Boolean).length : 0;
  const lines = emit(payload, provider);
  expect(lines).toHaveLength(before + 1);
  return lines[lines.length - 1];
}

const base = { session_id: "sess-1", cwd: "/tmp/proj" };

describe("hook event mapping", () => {
  it("maps session and turn boundaries to states", () => {
    expect(one({ ...base, hook_event_name: "SessionStart" }).state).toBe("idle");
    expect(one({ ...base, hook_event_name: "UserPromptSubmit" }).state).toBe("thinking");
    expect(one({ ...base, hook_event_name: "Stop" }).state).toBe("idle");
    expect(one({ ...base, hook_event_name: "PermissionRequest" }).activity).toBe("permission");
  });

  it("reads plan mode off permission_mode", () => {
    const l = one({ ...base, hook_event_name: "UserPromptSubmit", permission_mode: "plan" });
    expect(l.state).toBe("planning");
  });

  it("keeps SessionEnd and SubagentStop as end markers", () => {
    expect(one({ ...base, hook_event_name: "SessionEnd" }).state).toBe("end");
    expect(one({ ...base, hook_event_name: "SubagentStop" }).activity).toBe("subagent");
  });

  it("drops events it does not understand, and events with no session", () => {
    // Nothing is appended by any of these, so the file stays empty throughout.
    expect(emit({ ...base, hook_event_name: "SomeFutureHook" })).toHaveLength(0);
    expect(emit({ hook_event_name: "Stop" })).toHaveLength(0);
    expect(emit({ ...base, hook_event_name: "SessionStart", source: "compact" })).toHaveLength(0);
  });
});

describe("tool classification", () => {
  const pre = (tool: string, input?: unknown): Line =>
    one({ ...base, hook_event_name: "PreToolUse", tool_name: tool, tool_input: input });

  it("classifies edit, read and wait tools", () => {
    expect(pre("Edit").state).toBe("coding");
    expect(pre("Write").activity).toBe("edit");
    expect(pre("Read").state).toBe("researching");
    expect(pre("Grep").activity).toBe("read");
    expect(pre("AskUserQuestion").state).toBe("waiting");
  });

  it("matches MCP-prefixed tool names by suffix", () => {
    expect(pre("mcp__someserver__read").state).toBe("researching");
    expect(pre("mcp__editor__write").state).toBe("coding");
  });

  it("keeps the RAW tool name alongside the derived class", () => {
    // The derived axis is a lossy summary; analysis wants the original too.
    expect(pre("mcp__cairn__cairn_query").tool).toBe("mcp__cairn__cairn_query");
  });
});

describe("bash command classification", () => {
  const cmd = (command: string): string | undefined =>
    one({
      ...base,
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command },
    }).activity;

  it("recognizes test, build, commit and install work", () => {
    expect(cmd("npx vitest run")).toBe("test");
    expect(cmd("./gradlew test")).toBe("test");
    expect(cmd("npm run build")).toBe("build");
    expect(cmd("git commit -m x")).toBe("commit");
    expect(cmd("gh pr create")).toBe("commit");
    expect(cmd("npm install")).toBe("install");
    expect(cmd("ls -la")).toBe("command");
  });

  it("never records the command string itself", () => {
    const l = one({
      ...base,
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "curl -H 'Authorization: Bearer sk-secret' https://x" },
    });
    expect(JSON.stringify(l)).not.toContain("sk-secret");
    expect(JSON.stringify(l)).not.toContain("curl");
  });
});

describe("tool results", () => {
  const post = (tool: string, response: unknown, input?: unknown): Line =>
    one({
      ...base,
      hook_event_name: "PostToolUse",
      tool_name: tool,
      tool_input: input,
      tool_response: response,
    });

  it("extracts success from exit codes, booleans and error flags", () => {
    expect(post("Bash", { exit_code: 0 }).success).toBe(true);
    expect(post("Bash", { exitCode: 2 }).success).toBe(false);
    expect(post("Read", { is_error: true }).success).toBe(false);
    expect(post("Read", { success: true }).success).toBe(true);
    expect(post("Read", { metadata: { exit_code: 1 } }).success).toBe(false);
  });

  describe("real Claude Code response shapes", () => {
    // Measured across 3,768 successful and 346 failed tool results in the
    // operator's own transcripts: Claude Code reports NO exit code. It
    // returns a {stdout, stderr, interrupted, ...} object when the command
    // succeeded and a bare "Error: Exit code N" STRING when it did not.
    // Without these two rules the outcome column is permanently null for the
    // harness that produces most of the traffic.
    it("reads the stdout-shaped object as success", () => {
      const l = post("Bash", { stdout: "ok", stderr: "", interrupted: false, isImage: false });
      expect(l.success).toBe(true);
    });

    it("reads an Error string as failure", () => {
      expect(post("Bash", "Error: Exit code 1").success).toBe(false);
      expect(post("Bash", "Error: File has not been read yet.").success).toBe(false);
    });

    it("counts a zero exit code in a string as success", () => {
      expect(post("Bash", "Exit code 0").success).toBe(true);
    });

    it("refuses a verdict when the agent never got to run the command", () => {
      // A user rejection, an interruption or another tool's hook failing are
      // not the agent's test failing. Scoring them as failures would make a
      // careful operator look like a careless model.
      expect(post("Bash", "User rejected tool use").success).toBeUndefined();
      expect(post("Bash", "Error: PreToolUse:Edit hook error:").success).toBeUndefined();
      expect(post("Bash", { stdout: "", stderr: "", interrupted: true }).success).toBeUndefined();
    });

    it("scores a real failing test run end to end", () => {
      const l = post("Bash", "Error: Exit code 1", { command: "npx vitest run" });
      expect(l.state).toBe("failure");
      expect(l.activity).toBe("test");
    });

    it("scores a real passing test run end to end", () => {
      const l = post("Bash", { stdout: "390 passed", stderr: "", interrupted: false }, { command: "npx vitest run" });
      expect(l.state).toBe("success");
      expect(l.activity).toBe("test");
    });
  });

  it("records success on EVERY tool, not just test/build", () => {
    // pixel-office only needed it for the two states it renders; blackbox
    // wants the full outcome column for later analysis.
    expect(post("Edit", { is_error: false }).success).toBe(true);
  });

  it("promotes test and build results to success/failure states", () => {
    const t = post("Bash", { exit_code: 1 }, { command: "npx vitest run" });
    expect(t.state).toBe("failure");
    expect(t.activity).toBe("test");
    const b = post("Bash", { exit_code: 0 }, { command: "npm run build" });
    expect(b.state).toBe("success");
    expect(b.activity).toBe("build");
  });

  it("keeps the tool's real class on the completion event", () => {
    // pixel-office collapsed every completion to a generic "post_tool"
    // because its renderer only needed the state transition. That throws
    // away which KIND of work just finished — "did this commit fail?" is
    // unanswerable — and unlike a rendering choice, discarded telemetry
    // cannot be recovered later. The event name already distinguishes an
    // announcement from a completion, so the class is free to stay.
    expect(post("Bash", null, { command: "git commit -m x" }).activity).toBe("commit");
    expect(post("Edit", null).activity).toBe("edit");
    expect(post("Read", null).activity).toBe("read");
  });

  it("returns to thinking after an ordinary tool completes", () => {
    // Without this the last tool state would look like it ran until the next
    // hook fired — the model's own reasoning emits no hook of its own.
    expect(post("Read", null).state).toBe("thinking");
  });

  it("marks PostToolUseFailure as failure with the tool's activity", () => {
    const l = one({
      ...base,
      hook_event_name: "PostToolUseFailure",
      tool_name: "Bash",
      tool_input: { command: "npx vitest run" },
    });
    expect(l.state).toBe("failure");
    expect(l.activity).toBe("test");
  });

  it("records PostToolUseFailure as a failed OUTCOME, not just a state", () => {
    // Measured live: Claude Code fires PostToolUseFailure INSTEAD OF
    // PostToolUse — a failed run produces no PostToolUse at all. Leaving
    // success null here made every failure invisible to run scoring, so
    // pass rates read ~100% by construction.
    const l = one({
      ...base,
      hook_event_name: "PostToolUseFailure",
      tool_name: "Bash",
      tool_input: { command: "npx vitest run" },
    });
    expect(l.success).toBe(false);
  });

  it("still refuses a verdict when the failure was not the agent's work", () => {
    const rejected = one({
      ...base,
      hook_event_name: "PostToolUseFailure",
      tool_name: "Bash",
      tool_input: { command: "npx vitest run" },
      tool_response: "User rejected tool use",
    });
    expect(rejected.success).toBeUndefined();
    const hookErr = one({
      ...base,
      hook_event_name: "PostToolUseFailure",
      tool_name: "Edit",
      tool_response: "Error: PreToolUse:Edit hook error:",
    });
    expect(hookErr.success).toBeUndefined();
  });
});

describe("line shape and durability", () => {
  it("stamps a unique id, both clocks, provider and cwd", () => {
    const l = one({ ...base, hook_event_name: "Stop", agent_id: "sub-3" }, "codex");
    expect(l.v).toBe(1);
    expect(l.id).toMatch(/^[0-9a-f]{32}$/);
    expect(l.provider).toBe("codex");
    expect(l.session_id).toBe("sess-1");
    expect(l.agent_id).toBe("sub-3");
    expect(l.cwd).toBe("/tmp/proj");
    expect(l.ms).toBeGreaterThan(1_700_000_000_000);
    expect(l.ts).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/);
  });

  it("gives every event a distinct id so rescans dedup but events do not collide", () => {
    emit({ ...base, hook_event_name: "Stop" });
    emit({ ...base, hook_event_name: "Stop" });
    const lines = fs.readFileSync(out, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toHaveLength(2);
    expect(lines[0].id).not.toBe(lines[1].id);
  });

  it("appends rather than truncating, and creates the parent directory", () => {
    out = path.join(tmp.dir, "nested", "deep", "agent-events.jsonl");
    emit({ ...base, hook_event_name: "SessionStart" });
    expect(emit({ ...base, hook_event_name: "Stop" })).toHaveLength(2);
  });

  it("survives garbage input without a word of complaint", () => {
    const res = spawnSync("python3", [EMITTER, "--provider", "claude", "--out", out], {
      input: "not json at all",
      encoding: "utf8",
    });
    expect(res.status).toBe(0);
    expect(res.stderr).toBe("");
    expect(fs.existsSync(out)).toBe(false);
  });

  it("survives an unwritable output path", () => {
    const res = spawnSync(
      "python3",
      [EMITTER, "--provider", "claude", "--out", "/proc/nope/agent-events.jsonl"],
      { input: JSON.stringify({ ...base, hook_event_name: "Stop" }), encoding: "utf8" },
    );
    expect(res.status).toBe(0);
    expect(res.stderr).toBe("");
  });
});
