import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { tmpDir } from "../../helpers/tmp";
import { scan } from "@/lib/ingest/codex";
import { countUsageEvents, getOffset, putOffset, withStore } from "@/lib/store";
import { clearCache } from "@/lib/tags";

let tmp: { dir: string; cleanup: () => void };
let store: string;
let root: string;

beforeEach(() => {
  tmp = tmpDir("codex-scan");
  store = path.join(tmp.dir, "sessions-store.db");
  root = path.join(tmp.dir, "sessions");
  fs.mkdirSync(path.join(root, "2026/07/01"), { recursive: true });
  clearCache();
});

afterEach(() => {
  tmp.cleanup();
  clearCache();
});

function writeRollout(
  name: string,
  cwd: string,
  model: string,
  id: string,
  usage: Record<string, number>,
  effort?: string,
): string {
  const lines = [
    {
      type: "session_meta",
      timestamp: "2026-07-01T09:00:00.000Z",
      payload: { id, cwd },
    },
    { type: "turn_context", payload: { model, ...(effort ? { effort } : {}) } },
    {
      type: "event_msg",
      payload: { type: "token_count", info: { total_token_usage: usage } },
    },
  ];
  const p = path.join(root, "2026/07/01", name);
  fs.writeFileSync(p, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return p;
}

describe("codex scanner", () => {
  it("one delta row per rollout with normalized token buckets", () => {
    writeRollout("rollout-a.jsonl", "/Users/k/Projects/foo", "gpt-5.3-codex", "sess-a", {
      input_tokens: 1000,
      cached_input_tokens: 200,
      output_tokens: 300,
      reasoning_output_tokens: 50,
    });

    const summary = scan({ storePath: store, root, full: true });
    expect(summary.source).toBe("codex");
    expect(summary.count).toBe(1);

    withStore((db) => {
      const row = db
        .prepare(
          "SELECT model, input_tokens AS i, output_tokens AS o, cache_read_tokens AS cr, reasoning_tokens AS r FROM usage_events",
        )
        .get() as Record<string, unknown>;
      // uncached = 1000 - 200 = 800; Responses-API output_tokens CONTAINS
      // reasoning, so the stored visible output is 300 - 50 = 250 (the column
      // semantics lmstudio.ts established: output excludes reasoning).
      expect(row).toMatchObject({ model: "gpt-5.3-codex", i: 800, cr: 200, o: 250, r: 50 });
    }, store);
  });

  it("cumulative growth produces incremental deltas, not double counts", () => {
    const p = writeRollout("rollout-b.jsonl", "/p/foo", "gpt-5.3-codex", "sess-b", {
      input_tokens: 500,
      cached_input_tokens: 100,
      output_tokens: 100,
      reasoning_output_tokens: 0,
    });

    expect(scan({ storePath: store, root }).count).toBe(1);
    expect(scan({ storePath: store, root }).count).toBe(0);

    fs.rmSync(p);
    writeRollout("rollout-b.jsonl", "/p/foo", "gpt-5.3-codex", "sess-b", {
      input_tokens: 900,
      cached_input_tokens: 150,
      output_tokens: 250,
      reasoning_output_tokens: 20,
    });

    expect(scan({ storePath: store, root }).count).toBe(1);

    withStore((db) => {
      expect(countUsageEvents(db)).toBe(2);
      const sums = db
        .prepare(
          "SELECT SUM(input_tokens) AS i, SUM(output_tokens) AS o, SUM(cache_read_tokens) AS cr, SUM(reasoning_tokens) AS r FROM usage_events",
        )
        .get() as Record<string, number>;
      // Sum of deltas equals the final normalized cumulative (visible
      // output = 250 raw − 20 reasoning).
      expect(sums).toMatchObject({ i: 750, o: 230, cr: 150, r: 20 });
    }, store);
  });

  it("captures requested_effort from turn_context and persists it in the cursor", () => {
    const p = writeRollout(
      "rollout-e.jsonl",
      "/p/foo",
      "gpt-5.6-terra",
      "sess-e",
      { input_tokens: 100, cached_input_tokens: 0, output_tokens: 40, reasoning_output_tokens: 5 },
      "high",
    );

    expect(scan({ storePath: store, root }).count).toBe(1);

    withStore((db) => {
      expect(getOffset(db, "codex", "sess-e")).toBe("100,0,40,5,high");
    }, store);

    // Session grows with ONLY a new token_count (no fresh turn_context).
    fs.appendFileSync(
      p,
      JSON.stringify({
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: 300,
              cached_input_tokens: 0,
              output_tokens: 90,
              reasoning_output_tokens: 9,
            },
          },
        },
      }) + "\n",
    );

    expect(scan({ storePath: store, root }).count).toBe(1);

    withStore((db) => {
      const efforts = (
        db.prepare("SELECT DISTINCT requested_effort AS e FROM usage_events").all() as {
          e: string;
        }[]
      ).map((r) => r.e);
      expect(efforts).toEqual(["high"]);
    }, store);
  });

  it("old 4-field cursors still parse (no effort)", () => {
    withStore((db) => putOffset(db, "codex", "sess-g", "50,0,20,0"), store);

    writeRollout("rollout-g.jsonl", "/p/foo", "gpt-5.5", "sess-g", {
      input_tokens: 100,
      cached_input_tokens: 0,
      output_tokens: 40,
      reasoning_output_tokens: 0,
    });

    expect(scan({ storePath: store, root }).count).toBe(1);

    withStore((db) => {
      const row = db
        .prepare("SELECT input_tokens AS i, output_tokens AS o FROM usage_events")
        .get() as { i: number; o: number };
      expect(row).toEqual({ i: 50, o: 20 });
    }, store);
  });

  it("skips litellm-proxied sessions (litellm ingest owns those calls)", () => {
    const lines = [
      {
        type: "session_meta",
        timestamp: "2026-07-01T09:00:00.000Z",
        payload: { id: "sess-proxy", cwd: "/p/foo", model_provider: "litellm" },
      },
      { type: "turn_context", payload: { model: "kimi-k3" } },
      {
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: 1000,
              cached_input_tokens: 0,
              output_tokens: 100,
              reasoning_output_tokens: 0,
            },
          },
        },
      },
    ];
    fs.writeFileSync(
      path.join(root, "2026/07/01", "rollout-proxy.jsonl"),
      lines.map((l) => JSON.stringify(l)).join("\n") + "\n",
    );

    expect(scan({ storePath: store, root, full: true }).count).toBe(0);
    withStore((db) => expect(countUsageEvents(db)).toBe(0), store);
  });

  it("stamps each delta with its token_count's own timestamp, not session start", () => {
    const lines = [
      {
        type: "session_meta",
        timestamp: "2026-07-01T09:00:00.000Z",
        payload: { id: "sess-ts", cwd: "/p/foo" },
      },
      { type: "turn_context", payload: { model: "gpt-5.5" } },
      {
        type: "event_msg",
        timestamp: "2026-07-01T10:00:00.000Z",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: 100,
              cached_input_tokens: 0,
              output_tokens: 10,
              reasoning_output_tokens: 0,
            },
          },
        },
      },
      {
        type: "event_msg",
        timestamp: "2026-07-03T22:00:00.000Z",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: 400,
              cached_input_tokens: 0,
              output_tokens: 50,
              reasoning_output_tokens: 0,
            },
          },
        },
      },
    ];
    fs.writeFileSync(
      path.join(root, "2026/07/01", "rollout-ts.jsonl"),
      lines.map((l) => JSON.stringify(l)).join("\n") + "\n",
    );

    // A multi-day session must not book everything to its opening day: one
    // row per cumulative snapshot, each carrying that snapshot's timestamp.
    expect(scan({ storePath: store, root, full: true }).count).toBe(2);
    withStore((db) => {
      const rows = db
        .prepare("SELECT ts, input_tokens AS i FROM usage_events ORDER BY ts")
        .all() as { ts: string; i: number }[];
      expect(rows).toEqual([
        { ts: "2026-07-01T10:00:00.000Z", i: 100 },
        { ts: "2026-07-03T22:00:00.000Z", i: 300 },
      ]);
    }, store);
  });

  it("token_count before the first turn_context still gets the model", () => {
    // Real rollouts open with dozens of token_count events before any
    // turn_context. Resolving the model per-snapshot leaves those leading
    // rows with no model at all — they then price at $0 and vanish from
    // every per-model cut.
    const lines = [
      { type: "session_meta", timestamp: "2026-07-01T09:00:00.000Z", payload: { id: "sess-late", cwd: "/p/foo" } },
      {
        type: "event_msg",
        timestamp: "2026-07-01T09:01:00.000Z",
        payload: {
          type: "token_count",
          info: { total_token_usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10, reasoning_output_tokens: 0 } },
        },
      },
      { type: "turn_context", payload: { model: "gpt-5.5" } },
      {
        type: "event_msg",
        timestamp: "2026-07-01T09:02:00.000Z",
        payload: {
          type: "token_count",
          info: { total_token_usage: { input_tokens: 300, cached_input_tokens: 0, output_tokens: 40, reasoning_output_tokens: 0 } },
        },
      },
    ];
    fs.writeFileSync(
      path.join(root, "2026/07/01", "rollout-late.jsonl"),
      lines.map((l) => JSON.stringify(l)).join("\n") + "\n",
    );

    expect(scan({ storePath: store, root, full: true }).count).toBe(2);
    withStore((db) => {
      const models = db
        .prepare("SELECT DISTINCT model FROM usage_events ORDER BY model")
        .all() as { model: string | null }[];
      expect(models).toEqual([{ model: "gpt-5.5" }]);
    }, store);
  });

  it("skips malformed rollouts (no token_count / no cwd)", () => {
    fs.writeFileSync(
      path.join(root, "2026/07/01", "rollout-bad.jsonl"),
      JSON.stringify({ type: "session_meta", payload: { id: "x" } }) + "\n",
    );
    expect(scan({ storePath: store, root, full: true }).count).toBe(0);
  });
});
