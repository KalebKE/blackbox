import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { constants } from "node:buffer";
import { tmpDir } from "../../helpers/tmp";
import { writeOversized } from "../../helpers/oversized";
import * as agentEvents from "@/lib/ingest/agent-events";
import * as claude from "@/lib/ingest/claude";
import * as codex from "@/lib/ingest/codex";
import * as litellm from "@/lib/ingest/litellm";
import * as lmstudio from "@/lib/ingest/lmstudio";
import * as sessionTags from "@/lib/ingest/session-tags";
import { getSessionTags, withStore } from "@/lib/store";
import { clearCache } from "@/lib/tags";

/**
 * Every collector must read a file of any size. Each fixture here is larger
 * than the longest string V8 can hold (sparse on disk, so cheap), with real
 * records both before and after the bulk — a collector that decodes the whole
 * file at once cannot see either.
 */

const SLOW = 120_000;

let tmp: { dir: string; cleanup: () => void };
let store: string;

beforeEach(() => {
  tmp = tmpDir("large-files");
  store = path.join(tmp.dir, "store.db");
  clearCache();
});

afterEach(() => {
  tmp.cleanup();
  clearCache();
});

const json = (o: object): string => JSON.stringify(o);

function usageSums(where: string): Record<string, number> {
  return withStore(
    (db) =>
      db
        .prepare(
          `SELECT COUNT(*) AS n, SUM(input_tokens) AS i, SUM(cache_read_tokens) AS cr,
                  SUM(output_tokens) AS o, SUM(reasoning_tokens) AS r
             FROM usage_events WHERE ${where}`,
        )
        .get() as Record<string, number>,
    store,
  );
}

function behaviorRow(source: string): Record<string, unknown> | undefined {
  return withStore(
    (db) =>
      db
        .prepare(
          "SELECT session_id, model, tool_calls, edits_total FROM session_behavior WHERE source = ?",
        )
        .get(source) as Record<string, unknown> | undefined,
    store,
  );
}

describe("collectors read files larger than V8's longest string", () => {
  it(
    "codex: every snapshot of an oversized rollout ingests, behavior included, and a rescan adds nothing",
    () => {
      const root = path.join(tmp.dir, "sessions");
      const dir = path.join(root, "2026/10/13");
      fs.mkdirSync(dir, { recursive: true });
      const id = "01a135ed-a50e-7463-8fd8-73c3570cf8f2";
      const file = path.join(dir, `rollout-2026-10-13T08-42-09-${id}.jsonl`);
      const tokenCount = (ts: string, u: [number, number, number, number]) =>
        json({
          type: "event_msg",
          timestamp: ts,
          payload: {
            type: "token_count",
            info: {
              total_token_usage: {
                input_tokens: u[0],
                cached_input_tokens: u[1],
                output_tokens: u[2],
                reasoning_output_tokens: u[3],
              },
            },
          },
        });
      const size = writeOversized(
        file,
        [
          json({
            type: "session_meta",
            timestamp: "2026-10-13T08:42:09.000Z",
            payload: { id, cwd: "/Users/k/Projects/foo", model_provider: "openai" },
          }),
          json({ type: "turn_context", payload: { model: "gpt-5.6-sol", effort: "xhigh" } }),
          tokenCount("2026-10-13T09:00:00.000Z", [1000, 200, 300, 50]),
        ],
        [
          json({
            type: "response_item",
            timestamp: "2026-11-19T09:59:00.000Z",
            payload: {
              type: "function_call",
              name: "apply_patch",
              arguments: JSON.stringify({ input: "*** Begin Patch\n*** Update File: src/a.ts\n*** End Patch" }),
            },
          }),
          tokenCount("2026-11-19T10:00:00.000Z", [5000, 4000, 900, 100]),
        ],
      );
      expect(size).toBeGreaterThan(constants.MAX_STRING_LENGTH);

      expect(codex.scan({ root, storePath: store }).count).toBe(2);
      // Deltas sum to the final cumulative: uncached 5000−4000, visible
      // output 900−100.
      expect(usageSums(`session_id = '${id}'`)).toMatchObject({
        n: 2,
        i: 1000,
        cr: 4000,
        o: 800,
        r: 100,
      });
      expect(behaviorRow("codex")).toMatchObject({
        session_id: id,
        model: "gpt-5.6-sol",
        tool_calls: 1,
        edits_total: 1,
      });

      expect(codex.scan({ root, storePath: store }).count).toBe(0);
      expect(usageSums(`session_id = '${id}'`).n).toBe(2);
    },
    SLOW,
  );

  it(
    "claude: an oversized transcript ingests usage and behavior past the bulk",
    () => {
      const root = path.join(tmp.dir, "projects");
      fs.mkdirSync(path.join(root, "p"), { recursive: true });
      const file = path.join(root, "p", "155678d1-02d1-45b8-a662-cfbb35548d4e.jsonl");
      const assistant = (msgId: string, reqId: string, ts: string, content: object[]) =>
        json({
          type: "assistant",
          cwd: "/Users/k/Projects/foo",
          sessionId: "155678d1-02d1-45b8-a662-cfbb35548d4e",
          requestId: reqId,
          timestamp: ts,
          message: {
            id: msgId,
            model: "claude-opus-4-8",
            content,
            usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 300 },
          },
        });
      writeOversized(
        file,
        [assistant("msg-1", "req-1", "2026-11-20T10:00:00.000Z", [{ type: "text", text: "hi" }])],
        [
          assistant("msg-2", "req-2", "2026-11-25T07:57:00.000Z", [
            { type: "tool_use", id: "tu-1", name: "Edit", input: { file_path: "/p/a.ts" } },
          ]),
        ],
      );

      expect(claude.scan({ root, storePath: store }).count).toBe(2);
      expect(usageSums("agent = 'claude-code'")).toMatchObject({ n: 2, i: 20, o: 40, cr: 600 });
      expect(behaviorRow("claude")).toMatchObject({ tool_calls: 1, edits_total: 1 });
      expect(claude.scan({ root, storePath: store }).count).toBe(0);
    },
    SLOW,
  );

  it(
    "litellm: an oversized spend log ingests on the first scan",
    () => {
      const log = path.join(tmp.dir, "blackbox-usage.jsonl");
      const line = (id: string) =>
        json({ ts: "2026-11-20T10:00:00Z", model: "gemini-2.5-flash", litellm_call_id: id, input_tokens: 6, output_tokens: 1 });
      writeOversized(log, [line("call-1")], [line("call-2")]);

      expect(litellm.scan({ path: log, storePath: store }).count).toBe(2);
      expect(litellm.scan({ path: log, storePath: store }).count).toBe(0);
    },
    SLOW,
  );

  it(
    "agent-events: an oversized hook drop ingests on the first scan",
    () => {
      const drop = path.join(tmp.dir, "agent-events.jsonl");
      const line = (id: string) =>
        json({ v: 1, id, provider: "codex", session_id: "s1", event: "PostToolUse", ts: "2026-11-20T10:00:00Z" });
      writeOversized(drop, [line("ev-1")], [line("ev-2")]);

      expect(agentEvents.scan({ path: drop, storePath: store }).count).toBe(2);
      expect(agentEvents.scan({ path: drop, storePath: store }).count).toBe(0);
    },
    SLOW,
  );

  it(
    "session-tags: an oversized registration drop applies the registration past the bulk",
    () => {
      const drop = path.join(tmp.dir, "session-tags.jsonl");
      writeOversized(
        drop,
        [json({ source: "codex", session_id: "s1", tags: ["early"] })],
        [json({ source: "codex", session_id: "s1", tags: ["late"] })],
      );

      expect(sessionTags.scan({ path: drop, storePath: store }).count).toBe(2);
      withStore((db) => expect(getSessionTags(db, "codex", "s1")).toEqual(["late"]), store);
    },
    SLOW,
  );

  it(
    "lmstudio: an oversized server log ingests predictions on both sides of the bulk",
    () => {
      const root = path.join(tmp.dir, "server-logs");
      fs.mkdirSync(path.join(root, "2026-11"), { recursive: true });
      const prediction = (id: string) => [
        `[2026-11-20 09:21:48][INFO][gemma-4-31b-it] Generated prediction: {`,
        `  "id": "${id}",`,
        `  "created": 1784789876,`,
        `  "model": "gemma-4-31b-it",`,
        `  "usage": { "prompt_tokens": 100, "completion_tokens": 50 }`,
        `}`,
      ];
      writeOversized(
        path.join(root, "2026-11", "2026-11-20.1.log"),
        prediction("chatcmpl-before"),
        [...prediction("chatcmpl-after"), "[2026-11-20 09:21:50][INFO] done"],
        { fillerPrefix: "[2026-11-20 09:21:49][DEBUG] " },
      );

      expect(lmstudio.scan({ root, storePath: store }).count).toBe(2);
      expect(lmstudio.scan({ root, storePath: store }).count).toBe(0);
    },
    SLOW,
  );
});
