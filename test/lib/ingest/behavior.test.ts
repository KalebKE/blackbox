import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { tmpDir } from "../../helpers/tmp";
import { runBehavior } from "@/lib/ingest/behavior";
import { getOffset, openStore } from "@/lib/store";
import type Database from "better-sqlite3";

let tmp: { dir: string; cleanup: () => void };
let db: Database.Database;

beforeEach(() => {
  tmp = tmpDir("behavior");
  db = openStore(path.join(tmp.dir, "store.db"));
});

afterEach(() => {
  db.close();
  tmp.cleanup();
});

const toolUse = (name: string, input: object, id?: string) => ({
  type: "tool_use",
  ...(id ? { id } : {}),
  name,
  input,
});

// tool_result lines are USER-type transcript records; shapes below are
// copied from real transcripts (captured 2026-08-06).
const toolResult = (toolUseId: string, content: string, isError = false) => ({
  type: "user",
  timestamp: "2026-07-01T12:00:30.000Z",
  sessionId: "sess-c",
  message: {
    content: [
      { type: "tool_result", tool_use_id: toolUseId, content, ...(isError ? { is_error: true } : {}) },
    ],
  },
});

const claudeAssistant = (blocks: object[], model = "claude-opus-4-8", ts = "2026-07-01T12:00:00.000Z") => ({
  type: "assistant",
  timestamp: ts,
  sessionId: "sess-c",
  message: { model, content: blocks },
});

function writeLines(name: string, lines: object[]): string {
  const p = path.join(tmp.dir, name);
  fs.writeFileSync(p, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return p;
}

function row(source: string): unknown[] {
  return db
    .prepare(
      "SELECT session_id, model, turns, tool_calls, edits_total, edits_wo_read, writes_new FROM session_behavior WHERE source = ?",
    )
    .raw()
    .all(source);
}

describe("claude", () => {
  it("read-then-edit is warm, cold edit counts, new-file Write is a creation", () => {
    const p = writeLines("t.jsonl", [
      claudeAssistant([
        toolUse("Read", { file_path: "/a.ex" }),
        toolUse("Edit", { file_path: "/a.ex" }),
        toolUse("Edit", { file_path: "/cold.ex" }),
      ]),
      // A Write to a never-read path is a file CREATION — there was nothing
      // to read first, so it must not count as an edit-without-read.
      claudeAssistant([toolUse("Write", { file_path: "/b.ex" })]),
    ]);

    expect(runBehavior(db, "claude", p)).toBe("ok");
    expect(row("claude")).toEqual([["sess-c", "claude-opus-4-8", 2, 4, 2, 1, 1]]);
  });

  it("re-Write of a file created in-session is a warm overwrite-edit", () => {
    const p = writeLines("t.jsonl", [
      claudeAssistant([
        toolUse("Write", { file_path: "/n.ex" }),
        toolUse("Write", { file_path: "/n.ex" }),
        toolUse("Edit", { file_path: "/n.ex" }),
      ]),
    ]);

    runBehavior(db, "claude", p);
    // 1 creation, then overwrite + edit — both warm (the session wrote the
    // file's entire content; it knows what's in it).
    expect(row("claude")).toEqual([["sess-c", "claude-opus-4-8", 1, 3, 2, 0, 1]]);
  });

  it("NotebookRead seeds the window for NotebookEdit", () => {
    const p = writeLines("t.jsonl", [
      claudeAssistant([
        toolUse("NotebookRead", { notebook_path: "/nb.ipynb" }),
        toolUse("NotebookEdit", { notebook_path: "/nb.ipynb" }),
      ]),
    ]);

    runBehavior(db, "claude", p);
    expect(row("claude")).toEqual([["sess-c", "claude-opus-4-8", 1, 2, 1, 0, 0]]);
  });

  it("a Write whose result says 'updated' is a cold OVERWRITE, not a creation", () => {
    // The real counterexample class (15/561 writes measured): pipeline
    // scaffolding like plan.md gets overwritten with no prior read. The
    // harness's own tool_result text is ground truth — trust it over the
    // never-read inference.
    const p = writeLines("t.jsonl", [
      claudeAssistant([toolUse("Write", { file_path: "/plan.md" }, "tu-1")]),
      toolResult("tu-1", "The file /plan.md has been updated successfully. (file state is current)"),
    ]);

    runBehavior(db, "claude", p);
    expect(row("claude")).toEqual([["sess-c", "claude-opus-4-8", 1, 1, 1, 1, 0]]);
  });

  it("a Write whose result says 'created' is a creation even after a stale read", () => {
    const p = writeLines("t.jsonl", [
      claudeAssistant([
        toolUse("Read", { file_path: "/n.ex" }),
        toolUse("Write", { file_path: "/n.ex" }, "tu-2"),
      ]),
      toolResult("tu-2", "File created successfully at: /n.ex"),
    ]);

    runBehavior(db, "claude", p);
    expect(row("claude")).toEqual([["sess-c", "claude-opus-4-8", 1, 2, 0, 0, 1]]);
  });

  it("errored and denied tool calls are not edits at all", () => {
    const p = writeLines("t.jsonl", [
      claudeAssistant([
        toolUse("Read", { file_path: "/a.ex" }),
        toolUse("Edit", { file_path: "/a.ex" }, "tu-ok"),
        toolUse("Edit", { file_path: "/cold.ex" }, "tu-err"),
        toolUse("Write", { file_path: "/w.ex" }, "tu-denied"),
      ]),
      toolResult("tu-ok", "The file /a.ex has been updated successfully."),
      toolResult("tu-err", "Error: File has not been read yet. Read it first before writing to it.", true),
      toolResult(
        "tu-denied",
        "The user doesn't want to proceed with this tool use. The tool use was rejected.",
        true,
      ),
    ]);

    runBehavior(db, "claude", p);
    // One real edit; the failed Edit and the rejected Write never happened.
    expect(row("claude")).toEqual([["sess-c", "claude-opus-4-8", 1, 4, 1, 0, 0]]);
  });

  it("a failed Read does not seed the window", () => {
    const p = writeLines("t.jsonl", [
      claudeAssistant([
        toolUse("Read", { file_path: "/gone.ex" }, "tu-r"),
        toolUse("Edit", { file_path: "/gone.ex" }, "tu-e"),
      ]),
      toolResult("tu-r", "Error: file does not exist", true),
      toolResult("tu-e", "The file /gone.ex has been updated successfully."),
    ]);

    runBehavior(db, "claude", p);
    // The read failed, so the edit is cold.
    expect(row("claude")).toEqual([["sess-c", "claude-opus-4-8", 1, 2, 1, 1, 0]]);
  });

  it("read window is capped at 20 paths", () => {
    const fillers = Array.from({ length: 20 }, (_, i) =>
      toolUse("Read", { file_path: `/f${i + 1}.ex` }),
    );
    const p = writeLines("t.jsonl", [
      claudeAssistant([
        toolUse("Read", { file_path: "/target.ex" }),
        ...fillers,
        toolUse("Edit", { file_path: "/target.ex" }),
      ]),
    ]);

    runBehavior(db, "claude", p);
    // /target.ex was pushed out of the 20-path window by the fillers.
    expect(row("claude")).toEqual([["sess-c", "claude-opus-4-8", 1, 22, 1, 1, 0]]);
  });

  it("a <synthetic> first message does not claim the session's model", () => {
    const p = writeLines("t.jsonl", [
      claudeAssistant([], "<synthetic>"),
      claudeAssistant([toolUse("Edit", { file_path: "/x.ex" })], "claude-opus-5"),
    ]);

    runBehavior(db, "claude", p);
    expect(row("claude")).toEqual([["sess-c", "claude-opus-5", 2, 1, 1, 1, 0]]);
  });

  it("session_at is the session start — a resume does not drag old edits into a new week — a resume does not drag old edits into a new week", () => {
    const p = writeLines("t.jsonl", [
      claudeAssistant([toolUse("Edit", { file_path: "/a.ex" })]),
    ]);
    runBehavior(db, "claude", p);

    // Session resumed three weeks later: counts update, stamp does not.
    fs.appendFileSync(
      p,
      JSON.stringify(
        claudeAssistant([toolUse("Edit", { file_path: "/a.ex" })], "claude-opus-4-8", "2026-07-22T09:00:00.000Z"),
      ) + "\n",
    );
    runBehavior(db, "claude", p);

    const r = db
      .prepare("SELECT session_at, edits_total FROM session_behavior WHERE source='claude'")
      .get() as { session_at: string; edits_total: number };
    expect(r.edits_total).toBe(2);
    expect(r.session_at).toBe("2026-07-01T12:00:00.000Z");
  });
});

describe("codex", () => {
  it("prior mention counts as read; unmentioned apply_patch counts", () => {
    const patchKnown = "*** Begin Patch\n*** Update File: lib/known.ex\n@@\n-a\n+b\n*** End Patch";
    const patchCold = "*** Begin Patch\n*** Update File: lib/cold.ex\n@@\n-a\n+b\n*** End Patch";

    const p = writeLines("rollout-x.jsonl", [
      {
        type: "session_meta",
        timestamp: "2026-07-01T09:00:00.000Z",
        payload: { id: "sess-x", cwd: "/p" },
      },
      { type: "turn_context", payload: { model: "gpt-5.6-terra" } },
      {
        type: "response_item",
        payload: {
          type: "function_call",
          name: "shell",
          arguments: JSON.stringify({ command: ["cat", "lib/known.ex"] }),
        },
      },
      {
        type: "response_item",
        payload: {
          type: "function_call",
          name: "apply_patch",
          arguments: JSON.stringify({ input: patchKnown }),
        },
      },
      {
        type: "response_item",
        payload: {
          type: "function_call",
          name: "apply_patch",
          arguments: JSON.stringify({ input: patchCold }),
        },
      },
      { type: "response_item", payload: { type: "message", role: "assistant", content: [] } },
    ]);

    expect(runBehavior(db, "codex", p)).toBe("ok");
    expect(row("codex")).toEqual([["sess-x", "gpt-5.6-terra", 1, 3, 2, 1, 0]]);
  });

  it("Add File patches are creations, not cold edits", () => {
    const patchAdd = "*** Begin Patch\n*** Add File: lib/new.ex\n+defmodule New do\n*** End Patch";
    const p = writeLines("rollout-y.jsonl", [
      {
        type: "session_meta",
        timestamp: "2026-07-01T09:00:00.000Z",
        payload: { id: "sess-y", cwd: "/p" },
      },
      { type: "turn_context", payload: { model: "gpt-5.5" } },
      {
        type: "response_item",
        payload: {
          type: "function_call",
          name: "apply_patch",
          arguments: JSON.stringify({ input: patchAdd }),
        },
      },
    ]);

    expect(runBehavior(db, "codex", p)).toBe("ok");
    expect(row("codex")).toEqual([["sess-y", "gpt-5.5", 0, 1, 0, 0, 1]]);
  });
});

describe("size guard", () => {
  it("unchanged file skipped; changed file re-parsed", () => {
    const p = writeLines("t.jsonl", [claudeAssistant([toolUse("Write", { file_path: "/b.ex" })])]);

    expect(runBehavior(db, "claude", p)).toBe("ok");
    expect(runBehavior(db, "claude", p)).toBe("skip");
    expect(getOffset(db, "claude", `behavior:${p}`)).not.toBeNull();

    fs.appendFileSync(
      p,
      JSON.stringify(claudeAssistant([toolUse("Write", { file_path: "/c.ex" })])) + "\n",
    );
    expect(runBehavior(db, "claude", p)).toBe("ok");
    expect(row("claude")).toEqual([["sess-c", "claude-opus-4-8", 2, 2, 0, 0, 2]]);
  });
});
