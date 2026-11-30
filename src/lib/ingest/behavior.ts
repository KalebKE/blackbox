import type Database from "better-sqlite3";
import { getOffset, putOffset, upsertSessionBehavior } from "../store";
import { clearReadError, fileSize, jsonRecords, noteReadError } from "./util";

/**
 * Session-level tool-sequence signals: edits-without-prior-read.
 *
 * The one behavioral signal computable for BOTH harnesses from raw session
 * files — a fact about the tool-call sequence, not a vocabulary guess. The
 * read-window semantics come from crew's TranscriptMetrics (adopted from
 * anthropics/claude-code#42796): an edit to a file whose path is not among
 * the last 20 read paths counts as an edit-without-prior-read.
 *
 *  - claude — tool_use blocks paired with their tool_results. The RESULT is
 *    what counts: a Write reporting "created successfully" is a file
 *    creation, one reporting "has been updated" is an overwrite-edit, and a
 *    call the harness errored or the operator rejected is neither. Reads
 *    seed the window only when they succeeded.
 *  - codex — approximation (noted in the coverage matrix): edits are the
 *    `*** Update/Add/Delete File:` targets inside apply_patch arguments; a
 *    file counts as "read" when its path appears as a substring in any of the
 *    last 20 prior function_call argument strings.
 *
 * The pass re-parses the WHOLE file when its size changed (correct across
 * incremental-scan chunk boundaries), streaming it line by line so size never
 * matters, and upserts one row per FILE — Claude's subagent transcripts
 * (`agent-*.jsonl`) reuse the parent's sessionId, so keying on (source,
 * session_id, model) alone made them overwrite each other. Size guard:
 * `"behavior:" + path` cursor in ingest_offsets, independent of the
 * byte-offset usage cursors.
 *
 * `session_at` is the session's FIRST turn, not its last. Counts here are
 * whole-session cumulative, so they need a single point in time to bucket
 * by; the first turn is the only choice that is stable under re-parse (a
 * `--resume` weeks later would otherwise drag the session's entire lifetime
 * edit count into the resume week) and identical whether we scan mid-session
 * or after it ends. Sessions spanning a week boundary are attributed to the
 * week they began.
 */

const READ_WINDOW = 20;
const CLAUDE_EDIT_TOOLS = new Set(["edit", "write", "multiedit", "notebookedit"]);
const CLAUDE_READ_TOOLS = new Set(["read", "notebookread"]);
const PATCH_TARGET = /^\*\*\* (Update|Add|Delete) File: (.+)$/gm;

interface Signals {
  session_id: string | null;
  model: string | null;
  /** The session's FIRST turn — see the `session_at` note in the header. */
  session_at: string | null;
  turns: number;
  tool_calls: number;
  edits_total: number;
  edits_wo_read: number;
  /** File CREATIONS — a Write/Add to a path this session never read or
   * wrote before. Nothing existed to read, so these are not cold edits;
   * they're a separate signal (scaffolding volume). */
  writes_new: number;
}

export function runBehavior(
  db: Database.Database,
  harness: "claude" | "codex",
  file: string,
): "ok" | "skip" | "error" {
  const cursorKey = `behavior:${file}`;
  let size: number;
  let signals: Signals;
  try {
    size = fileSize(file);
    if (getOffset(db, harness, cursorKey) === String(size)) return "skip";
    const records = jsonRecords(file, size);
    signals = harness === "claude" ? claudeSignals(records) : codexSignals(records);
  } catch (e) {
    return noteReadError(db, harness, "behavior", file, e) ? "error" : "skip";
  }
  clearReadError(db, harness, "behavior", file);

  // A row is only useful if it can join per-model discipline views.
  if (typeof signals.session_id !== "string" || typeof signals.model !== "string") {
    return "skip";
  }

  upsertSessionBehavior(db, {
    source: harness,
    session_id: signals.session_id,
    model: signals.model,
    session_at: signals.session_at,
    turns: signals.turns,
    tool_calls: signals.tool_calls,
    edits_total: signals.edits_total,
    edits_wo_read: signals.edits_wo_read,
    writes_new: signals.writes_new,
    file,
  });
  putOffset(db, harness, cursorKey, size);
  return "ok";
}

// -------------------------------------------------------------------
// Claude transcripts (tool_use blocks in assistant messages)
// -------------------------------------------------------------------

/** What the harness said actually happened, keyed by tool_use id. */
interface ToolOutcome {
  ok: boolean;
  created: boolean;
  overwrote: boolean;
}

function resultText(c: unknown): string {
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return "";
  return c
    .map((x) =>
      typeof x === "object" && x !== null && typeof (x as Record<string, unknown>).text === "string"
        ? ((x as Record<string, unknown>).text as string)
        : "",
    )
    .join(" ");
}

/**
 * Index a record's tool_results by the tool_use each answers.
 *
 * These are USER-type records — the assistant states an intent, the harness
 * reports the outcome, and only the second one is a fact. Measured on real
 * transcripts: ~2.7% of Writes overwrite a file the session never read, so
 * inferring creation from "no prior read" is wrong that often; and failed or
 * user-denied calls were being counted as edits that never occurred.
 */
function collectResults(obj: Record<string, unknown>, out: Map<string, ToolOutcome>): void {
  if (obj.type !== "user") return;
  const msg = obj.message;
  if (typeof msg !== "object" || msg === null) return;
  const content = (msg as Record<string, unknown>).content;
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const b = block as Record<string, unknown>;
    if (b.type !== "tool_result" || typeof b.tool_use_id !== "string") continue;
    const text = resultText(b.content);
    out.set(b.tool_use_id, {
      ok: b.is_error !== true,
      created: /created successfully/i.test(text),
      overwrote: /updated successfully|has been updated/i.test(text),
    });
  }
}

/** A tool call that named a file, in transcript order. */
interface PathCall {
  name: string;
  path: string;
  id: string | null;
}

/**
 * One streaming pass: session facts and tool calls as they come, and every
 * tool_result indexed. A result can follow its call by any distance, so the
 * file-level verdicts fold the recorded calls only once the results are all
 * in — the calls are a few short strings each, never the transcript.
 */
function claudeSignals(records: Iterable<Record<string, unknown>>): Signals {
  const s: Signals = {
    session_id: null,
    model: null,
    session_at: null,
    turns: 0,
    tool_calls: 0,
    edits_total: 0,
    edits_wo_read: 0,
    writes_new: 0,
  };
  const results = new Map<string, ToolOutcome>();
  const calls: PathCall[] = [];

  for (const obj of records) {
    collectResults(obj, results);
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
    // `<synthetic>` marks harness-generated error/interrupt messages, not a
    // model that did work — the usage ingest refuses it too (claude.ts).
    if (s.model === null && typeof m.model === "string" && m.model !== "<synthetic>") {
      s.model = m.model;
    }
    s.session_at = minTs(s.session_at, obj.timestamp);
    s.turns += 1;

    const content = Array.isArray(m.content) ? m.content : [];
    for (const block of content) {
      if (typeof block !== "object" || block === null) continue;
      const b = block as Record<string, unknown>;
      if (b.type !== "tool_use") continue;
      s.tool_calls += 1;

      const path = claudePath(b.input);
      if (path === null) continue;
      calls.push({
        name: typeof b.name === "string" ? b.name.toLowerCase() : "",
        path,
        id: typeof b.id === "string" ? b.id : null,
      });
    }
  }

  const recentReads: string[] = [];
  const authored = new Set<string>();
  for (const { name, path, id } of calls) {
    // A call the harness rejected or that errored out did not happen: it
    // read nothing and edited nothing. It still counts as a tool CALL.
    const res = id !== null ? results.get(id) : undefined;
    if (res && !res.ok) continue;

    if (CLAUDE_READ_TOOLS.has(name)) {
      pushWindow(recentReads, path);
    } else if (CLAUDE_EDIT_TOOLS.has(name)) {
      const known = recentReads.includes(path) || authored.has(path);
      // The result text is ground truth: "created successfully" means the
      // file did not exist, "has been updated" means it did. The
      // never-read inference is only a FALLBACK for calls whose result the
      // transcript doesn't carry (a session still in flight, an older
      // format), and it is wrong ~2.7% of the time.
      const creation =
        res?.created === true || (res?.overwrote !== true && name === "write" && !known);
      if (creation) {
        s.writes_new += 1;
        authored.add(path);
        continue;
      }
      s.edits_total += 1;
      if (!known) s.edits_wo_read += 1;
      if (name === "write") authored.add(path);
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

function codexSignals(records: Iterable<Record<string, unknown>>): Signals {
  const s: Signals = {
    session_id: null,
    model: null,
    session_at: null,
    turns: 0,
    tool_calls: 0,
    edits_total: 0,
    edits_wo_read: 0,
    writes_new: 0,
  };
  const recentArgs: string[] = [];

  for (const rec of records) {
    s.session_at = minTs(s.session_at, rec.timestamp);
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
        const target = match[2].trim().replace(/"$/, "");
        // `Add File` creates — nothing existed to read (claude's Write case).
        if (match[1] === "Add") {
          s.writes_new += 1;
          continue;
        }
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

function minTs(acc: string | null, ts: unknown): string | null {
  if (typeof ts !== "string") return acc;
  if (acc === null || ts < acc) return ts;
  return acc;
}
