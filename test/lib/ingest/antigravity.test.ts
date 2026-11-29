import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { tmpDir } from "../../helpers/tmp";
import { conversation, conversationPath, lenField, materialize, varintField } from "../../helpers/antigravity-fixture";
import { createFixtureDb, insertTerminal } from "../../helpers/fixture-db";
import { decodeStepUsage, scan } from "@/lib/ingest/antigravity";
import { countUsageEvents, withStore } from "@/lib/store";
import { clearCache } from "@/lib/tags";
import { clearConfigCache } from "@/lib/config";
import { clearWorkflowCache } from "@/lib/crew-workflows";
import { ratesFor, clearPricingCache } from "@/lib/rates";

const PRINT = "dbd7cffe-dc6c-45da-9818-38c89c97a989";
const THINK = "992eacc6-43f1-4d02-8e03-8dabb14fa0f3";
const PARENT = "c28a6f95-92a8-48e4-8043-b8231da600f7";
const SUBAGENT = "0f31323c-6031-41e9-90d7-468845e05830";
const WORKFLOW = "0f0715d7-b8d0-42a0-925f-fb630a7f4140";

let tmp: { dir: string; cleanup: () => void };
let store: string;
let root: string;

beforeEach(() => {
  tmp = tmpDir("antigravity-scan");
  store = path.join(tmp.dir, "store.db");
  root = path.join(tmp.dir, "antigravity-cli");
  clearCache();
});

afterEach(() => {
  tmp.cleanup();
  clearCache();
});

type Row = Record<string, unknown>;

function rows(where = "1=1"): Row[] {
  return withStore(
    (db) =>
      db
        .prepare(
          `SELECT ts, source, lane, agent, model, session_id, project, input_tokens, output_tokens,
                  cache_read_tokens, cache_write_tokens, reasoning_tokens, requested_effort,
                  cost_usd_reported, work_ref, raw_ref, cwd, dedup_key,
                  (SELECT json_group_array(tag) FROM usage_event_tags t WHERE t.event_id = usage_events.id) AS tags
             FROM usage_events WHERE ${where} ORDER BY ts`,
        )
        .all() as Row[],
    store,
  );
}

function sums(where = "1=1"): Record<string, number> {
  return withStore(
    (db) =>
      db
        .prepare(
          `SELECT COUNT(*) AS n, SUM(input_tokens) AS input, SUM(output_tokens) AS output,
                  SUM(reasoning_tokens) AS reasoning, SUM(cache_read_tokens) AS cache_read
             FROM usage_events WHERE ${where}`,
        )
        .get() as Record<string, number>,
    store,
  );
}

describe("antigravity step usage decoding", () => {
  it("reads one model call's usage from a real step's metadata", () => {
    const step = conversation(THINK).steps.find((s) => s.idx === 1)!;
    expect(decodeStepUsage(Buffer.from(step.metadata!, "base64"))).toEqual({
      model_enum: 1318,
      input_tokens: 10115,
      output_tokens: 151,
      thinking_tokens: 148,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      response_id: "osILa-vPEOSsm9cPkI_1mQs",
      ts: "2026-11-29T06:13:57.065Z",
    });
  });

  it("steps without a model call, and malformed blobs, decode to null", () => {
    const user = conversation(PRINT).steps.find((s) => s.step_type === 14)!;
    expect(decodeStepUsage(Buffer.from(user.metadata!, "base64"))).toBeNull();
    expect(decodeStepUsage(Buffer.from([0x0a, 0xff, 0xff, 0x01]))).toBeNull();
    expect(decodeStepUsage(Buffer.alloc(0))).toBeNull();
    // A usage record whose counters are all zero (a call that never returned).
    expect(decodeStepUsage(lenField(9, varintField(1, 1535)))).toBeNull();
  });
});

describe("antigravity scanner", () => {
  it("one row per model call; totals match the print-mode stream's own result.usage", () => {
    materialize(root, { only: [PRINT] });
    const summary = scan({ root, storePath: store });
    expect(summary).toMatchObject({ source: "antigravity", count: 4, files: 1, scanned_files: 1 });

    // `--conversation` makes result.usage cumulative over the conversation, so
    // the final run's figure is the whole conversation's ground truth.
    const truth = conversation(PRINT).stream_result_usage!;
    expect(sums()).toEqual({
      n: 4,
      input: truth.input_tokens,
      output: truth.output_tokens - truth.thinking_tokens,
      reasoning: truth.thinking_tokens,
      cache_read: truth.cache_read_tokens,
    });

    const last = rows().at(-1)!;
    expect(last).toMatchObject({
      ts: "2026-11-29T05:51:46.482Z",
      source: "antigravity",
      agent: "antigravity",
      lane: "interactive",
      model: "gemini-3.8-flash",
      requested_effort: "low",
      session_id: PRINT,
      project: "print",
      cwd: "/tmp/agy-fixture/print",
      input_tokens: 2344,
      output_tokens: 1,
      cache_read_tokens: 7633,
      cache_write_tokens: 0,
      reasoning_tokens: 0,
      cost_usd_reported: null,
      work_ref: null,
      dedup_key: "antigravity:cL0La5uAEaqujdoP-uPIuAo",
      raw_ref: `${conversationPath(root, PRINT)}#step=8`,
    });
    expect(JSON.parse(String(last.tags))).toEqual(["interactive"]);
  });

  it("thinking is split out of output_tokens; the effort comes from the model's label", () => {
    materialize(root, { only: [THINK] });
    scan({ root, storePath: store });
    const truth = conversation(THINK).stream_result_usage!;
    expect(rows()).toEqual([
      expect.objectContaining({
        model: "gemini-3.8-flash",
        requested_effort: "high",
        input_tokens: truth.input_tokens,
        output_tokens: truth.output_tokens - truth.thinking_tokens,
        reasoning_tokens: truth.thinking_tokens,
      }),
    ]);
  });

  it("re-scans never double count: unchanged files are skipped, --full re-reads idempotently", () => {
    materialize(root);
    const first = scan({ root, storePath: store });
    expect(first.count).toBe(16);
    expect(scan({ root, storePath: store })).toMatchObject({ count: 0, scanned_files: 0 });
    expect(scan({ root, storePath: store, full: true })).toMatchObject({ count: 0, scanned_files: 5 });
    withStore((db) => expect(countUsageEvents(db)).toBe(16), store);
  });

  it("a conversation that grows is re-read and only its new calls are added", () => {
    materialize(root, { only: [PRINT] });
    expect(scan({ root, storePath: store }).count).toBe(4);

    // agy appends the next turn's steps; a copied call with a new response id
    // stands in for the next model response.
    const meta = Buffer.from(conversation(PRINT).steps.find((s) => s.idx === 8)!.metadata!, "base64");
    const next = Buffer.from(meta.toString("latin1").split("cL0La5uAEaqujdoP-uPIuAo").join("cL0La5uAEaqujdoP-uPIuAX"), "latin1");
    const db = new Database(conversationPath(root, PRINT));
    db.prepare("INSERT INTO steps (idx, step_type, status, metadata) VALUES (9, 15, 3, ?)").run(next);
    db.close();

    expect(scan({ root, storePath: store }).count).toBe(1);
    expect(sums().n).toBe(5);
  });

  it("the same model response seen in two conversations (a fork) counts once", () => {
    materialize(root, { only: [PRINT] });
    fs.copyFileSync(conversationPath(root, PRINT), path.join(root, "conversations", "11111111-2222-3333-4444-555555555555.db"));
    expect(scan({ root, storePath: store }).count).toBe(4);
  });

  it("a subagent books to its parent's session; its context compaction is a billed call, counted once", () => {
    materialize(root, { only: [PARENT, SUBAGENT] });
    scan({ root, storePath: store });

    const sub = rows(`raw_ref LIKE '%${SUBAGENT}%'`);
    expect(sub).toHaveLength(4);
    expect(new Set(sub.map((r) => r.session_id))).toEqual(new Set([PARENT]));
    expect(sub.every((r) => r.model === "gemini-4-neon" && r.requested_effort === "xhigh")).toBe(true);
    expect(sub.every((r) => r.project === "sample-app" && r.lane === "interactive")).toBe(true);
    // Step 147 is a compaction: 11,098 output of which 141 thinking. agy keeps
    // a second copy of the usage inside the step (field 28); it is not re-read.
    expect(sub.find((r) => String(r.raw_ref).endsWith("#step=147"))).toMatchObject({
      input_tokens: 11988,
      output_tokens: 10957,
      reasoning_tokens: 141,
      cache_read_tokens: 508339,
    });
    expect(sums(`raw_ref LIKE '%${PARENT}%'`).n).toBe(3);
  });

  it("names the model from another conversation when this one's generation records are gone", () => {
    materialize(root, { only: [PARENT, SUBAGENT] });
    const db = new Database(conversationPath(root, SUBAGENT));
    db.exec("DELETE FROM gen_metadata"); // what `agy conversations compact` may leave behind
    db.close();
    scan({ root, storePath: store });
    expect(rows(`raw_ref LIKE '%${SUBAGENT}%'`).map((r) => r.model)).toEqual(Array(4).fill("gemini-4-neon"));
  });

  it("takes the workspace from the conversation itself when the summaries index is missing", () => {
    materialize(root, { only: [PRINT], summaries: false });
    scan({ root, storePath: store });
    expect(rows().every((r) => r.cwd === "/tmp/agy-fixture/print")).toBe(true);
  });

  it("skips files that are not readable conversation stores", () => {
    materialize(root, { only: [PRINT] });
    fs.writeFileSync(path.join(root, "conversations", "99999999-0000-0000-0000-000000000000.db"), "not sqlite");
    fs.writeFileSync(path.join(root, "conversations", `${PRINT}.db.bak`), "a backup is not a conversation");
    expect(scan({ root, storePath: store })).toMatchObject({ count: 4, files: 2, scanned_files: 1 });
    expect(scan({ root: path.join(tmp.dir, "absent"), storePath: store })).toMatchObject({ count: 0, files: 0 });
  });

  it("Skeleton Crew workflow sessions get the desktop store's run, repo and pipeline lane", () => {
    const desk = path.join(tmp.dir, "Skeleton Crew");
    fs.mkdirSync(desk);
    const cfg = path.join(tmp.dir, "config.yaml");
    fs.writeFileSync(cfg, `integrations:\n  skeleton_crew:\n    desktop_root: ${desk}\n`);
    const saved = { config: process.env.BLACKBOX_CONFIG, events: process.env.BLACKBOX_EVENTS_DB };
    process.env.BLACKBOX_CONFIG = cfg;
    process.env.BLACKBOX_EVENTS_DB = createFixtureDb(desk);
    clearConfigCache();
    clearWorkflowCache();
    try {
      const workspace = path.join(desk, "worktrees", "repo", "workflow-3f0e2c9a69a7e8e23b01c6ab01ebb70f");
      insertTerminal(process.env.BLACKBOX_EVENTS_DB, {
        id: "t1",
        kind: "workflow_agent",
        run_id: "run-9",
        repo_id: "tracklite",
        model_session_id: WORKFLOW,
        workspace_path: workspace,
        selection: { agent: "antigravity", model: "gemini-3.8-flash" },
      });
      materialize(root, { only: [WORKFLOW], desktop: desk });
      expect(scan({ root, storePath: store }).count).toBe(4);
      const all = rows();
      expect(all.every((r) => r.lane === "pipeline" && r.source === "skeleton-crew")).toBe(true);
      expect(all[0]).toMatchObject({ agent: "antigravity", work_ref: "run-9", project: "tracklite", session_id: WORKFLOW });
      expect(JSON.parse(String(all[0].tags)).sort()).toEqual(["skeleton-crew", "tracklite"]);
    } finally {
      process.env.BLACKBOX_CONFIG = saved.config;
      process.env.BLACKBOX_EVENTS_DB = saved.events;
      clearConfigCache();
      clearWorkflowCache();
    }
  });
});

describe("antigravity pricing", () => {
  afterEach(() => clearPricingCache());

  it("every Gemini model agy serves has a list rate (LiteLLM gemini/ entries)", () => {
    clearPricingCache();
    expect(ratesFor("gemini-3.8-flash")).toMatchObject({ input_per_m: 0.75, output_per_m: 3.75, cache_read_per_m: 0.075 });
    expect(ratesFor("gemini-4-neon")).toMatchObject({ input_per_m: 3, output_per_m: 15, cache_read_per_m: 0.15 });
    expect(ratesFor("gemini-4-carbon")).toMatchObject({ input_per_m: 2, output_per_m: 10, cache_read_per_m: 0.1 });
    expect(ratesFor("gemini-4-argon")).toMatchObject({ input_per_m: 2, output_per_m: 10, cache_read_per_m: 0.1 });
    expect(ratesFor("gemini-4-hydrogen")).toMatchObject({ input_per_m: 1.5, output_per_m: 7.5, cache_read_per_m: 0.075 });
  });

  // `agy models` names the model each orchestrator runs on: "Orchestrator
  // (Neon)", "Orchestrator (Carbon)", "Orchestrator (Argon)". They have no
  // upstream price, so they are priced as that model rather than as unknown.
  it("prices each orchestrator as the Gemini model agy says it runs on", () => {
    clearPricingCache();
    const neon = ratesFor("gemini-4-neon");
    const carbon = ratesFor("gemini-4-carbon");
    const argon = ratesFor("gemini-4-argon");
    for (const [id, base] of [
      ["gemini-pro-orchestrator-neon", neon],
      ["gemini-pro-orchestrator", carbon],
      ["gemini-pro-orchestrator-argon", argon],
    ] as const) {
      const r = ratesFor(id);
      expect(r.input_per_m).toBeGreaterThan(0);
      expect({ i: r.input_per_m, o: r.output_per_m, c: r.cache_read_per_m }).toEqual({
        i: base.input_per_m,
        o: base.output_per_m,
        c: base.cache_read_per_m,
      });
    }
  });
});
