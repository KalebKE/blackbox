import fs from "node:fs";
import type Database from "better-sqlite3";
import { getOffset, putOffset, upsertSessionBehavior } from "../store";
import { parseJson } from "./util";

/**
 * Session-level tool-sequence signals: edits-without-prior-read.
 *
 * The one behavioral signal computable for BOTH harnesses from raw session
 * files — a fact about the tool-call sequence, not a vocabulary guess. The
 * read-window semantics come from crew's TranscriptMetrics (adopted from
 * anthropics/claude-code#42796): an edit to a file whose path is not among
 * the last 20 read paths counts as an edit-without-prior-read.
 *
 *  - claude — exact port: tool_use blocks; Read pushes input.file_path into
 *    the window; Edit/Write/MultiEdit/NotebookEdit are edits.
 *  - codex — approximation (noted in the coverage matrix): edits are the
 *    `*** Update/Add/Delete File:` targets inside apply_patch arguments; a
 *    file counts as "read" when its path appears as a substring in any of the
 *    last 20 prior function_call argument strings.
 *
 * Session files are one-file-per-session, so the pass re-parses the WHOLE
 * file when its size changed (correct across incremental-scan chunk
 * boundaries) and upserts one session_behavior row per
 * (source, session_id, model). Size guard: `"behavior:" + path` cursor in
 * ingest_offsets, independent of the byte-offset usage cursors.
 */

const READ_WINDOW = 20;
const CLAUDE_EDIT_TOOLS = new Set(["edit", "write", "multiedit", "notebookedit"]);
const PATCH_TARGET = /^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm;

interface Signals {
  session_id: string | null;
  model: string | null;
  last_ts: string | null;
  turns: number;
  tool_calls: number;
  edits_total: number;
  edits_wo_read: number;
}

export function runBehavior(
  db: Database.Database,
  harness: "claude" | "codex",
  file: string,
): "ok" | "skip" {
  let size: number;
  try {
    size = fs.statSync(file).size;
  } catch {
    return "skip";
  }
  const cursorKey = `behavior:${file}`;
  if (getOffset(db, harness, cursorKey) === String(size)) return "skip";

  let content: string;
  try {
    content = fs.readFileSync(file, "utf8");
  } catch {
    return "skip";
  }

  const lines = content
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map(parseJson)
    .filter((l): l is Record<string, unknown> => l !== null);

  const signals = harness === "claude" ? claudeSignals(lines) : codexSignals(lines);

  // A row is only useful if it can join per-model discipline views.
  if (typeof signals.session_id !== "string" || typeof signals.model !== "string") {
    return "skip";
  }

  upsertSessionBehavior(db, {
    source: harness,
    session_id: signals.session_id,
    model: signals.model,
    last_ts: signals.last_ts,
    turns: signals.turns,
    tool_calls: signals.tool_calls,
    edits_total: signals.edits_total,
    edits_wo_read: signals.edits_wo_read,
    file,
  });
  putOffset(db, harness, cursorKey, size);
  return "ok";
}

// -------------------------------------------------------------------
// Claude transcripts (tool_use blocks in assistant messages)
// -------------------------------------------------------------------

function claudeSignals(lines: Record<string, unknown>[]): Signals {
  const s: Signals = {
    session_id: null,
    model: null,
    last_ts: null,
    turns: 0,
    tool_calls: 0,
    edits_total: 0,
    edits_wo_read: 0,
  };
  const recentReads: string[] = [];

  for (const obj of lines) {
    if (obj.type !== "assistant") continue;
    const msg = obj.message;
    if (typeof msg !== "object" || msg === null) continue;
    const m = msg as Record<string, unknown>;

    s.session_id ??=
      typeof obj.sessionId === "string"
        ? obj.sessionId
        : typeof obj.session_id === "string"
          ? obj.session_id
          : null;
    s.model ??= typeof m.model === "string" ? m.model : null;
    s.last_ts = maxTs(s.last_ts, obj.timestamp);
    s.turns += 1;

    const content = Array.isArray(m.content) ? m.content : [];
    for (const block of content) {
      if (typeof block !== "object" || block === null) continue;
      const b = block as Record<string, unknown>;
      if (b.type !== "tool_use") continue;
      s.tool_calls += 1;

      const name = typeof b.name === "string" ? b.name.toLowerCase() : "";
      const path = claudePath(b.input);
      if (path === null) continue;

      if (name === "read") {
        pushWindow(recentReads, path);
      } else if (CLAUDE_EDIT_TOOLS.has(name)) {
        s.edits_total += 1;
        if (!recentReads.includes(path)) s.edits_wo_read += 1;
      }
    }
  }
  return s;
}

function claudePath(input: unknown): string | null {
  if (typeof input !== "object" || input === null) return null;
  const i = input as Record<string, unknown>;
  const p = i.file_path ?? i.path ?? i.notebook_path;
  return typeof p === "string" ? p : null;
}

// -------------------------------------------------------------------
// Codex rollouts (function_call response items)
// -------------------------------------------------------------------

function codexSignals(lines: Record<string, unknown>[]): Signals {
  const s: Signals = {
    session_id: null,
    model: null,
    last_ts: null,
    turns: 0,
    tool_calls: 0,
    edits_total: 0,
    edits_wo_read: 0,
  };
  const recentArgs: string[] = [];

  for (const rec of lines) {
    s.last_ts = maxTs(s.last_ts, rec.timestamp);
    const payload = rec.payload as Record<string, unknown> | undefined;

    if (rec.type === "session_meta" && payload && typeof payload.id === "string") {
      s.session_id ??= payload.id;
    } else if (rec.type === "turn_context" && payload && typeof payload.model === "string") {
      s.model ??= payload.model;
    } else if (rec.type === "response_item" && payload?.type === "function_call") {
      s.tool_calls += 1;
      const args = typeof payload.arguments === "string" ? payload.arguments : "";
      // arguments is a JSON-encoded string, so patch text carries literal \n
      // escapes — unescape before scanning for file markers.
      const unescaped = args.replaceAll("\\n", "\n");
      for (const match of unescaped.matchAll(PATCH_TARGET)) {
        const target = match[1].trim().replace(/"$/, "");
        s.edits_total += 1;
        // Check the window BEFORE pushing this call's own args — a patch
        // always names its target, so it must not count as its own read.
        if (!recentArgs.some((a) => a.includes(target))) s.edits_wo_read += 1;
      }
      pushWindow(recentArgs, args);
    } else if (
      rec.type === "response_item" &&
      payload?.type === "message" &&
      payload.role === "assistant"
    ) {
      s.turns += 1;
    }
  }
  return s;
}

// -------------------------------------------------------------------
// Shared helpers
// -------------------------------------------------------------------

function pushWindow(list: string[], value: string): void {
  list.push(value);
  if (list.length > READ_WINDOW) list.shift();
}

function maxTs(acc: string | null, ts: unknown): string | null {
  if (typeof ts !== "string") return acc;
  if (acc === null || ts > acc) return ts;
  return acc;
}
