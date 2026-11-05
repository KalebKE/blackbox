import { beforeEach, afterEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { tmpDir } from "../../helpers/tmp";
import { run as importTelemetry } from "@/cli/commands/telemetry";
import { ingestAgentLoopBatch } from "@/lib/agent-loop/ingest";
import { saveSnapshot, addLink } from "@/lib/deliveries/ledger";
import { assessmentHash } from "@/lib/deliveries/assessor";
import {
  analyzeDashboard,
  efficiencyQuery,
  refreshEfficiency,
} from "@/lib/deliveries/efficiency";
import { withStore, upsertModelRate } from "@/lib/store";
import { scan as scanClaude } from "@/lib/ingest/claude";
import { scan as scanCodex } from "@/lib/ingest/codex";
import type { AgentLoopObservation } from "@/lib/agent-loop/contract";
import { assessment, pr } from "./fixtures";

let temp: ReturnType<typeof tmpDir>, store: string;
beforeEach(() => {
  temp = tmpDir("tool-neutral");
  store = path.join(temp.dir, "store.db");
  vi.stubEnv("BLACKBOX_STORE_DB", store);
  vi.stubEnv("BLACKBOX_EFFICIENCY_DIR", path.join(temp.dir, "cache"));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  temp.cleanup();
});
function seed(n: number, merged = true) {
  const p = pr(n, { ...(merged ? {} : { merged_at: null, merge_sha: null }) });
  saveSnapshot(p, store);
  withStore(
    (db) =>
      db
        .prepare(
          "INSERT INTO delivery_assessments VALUES (?,?,?,?,?,?,?,?,?,?)",
        )
        .run(
          `assessment-${n}`,
          p.id,
          assessmentHash([p]),
          "test",
          "2026-11-01T00:00:00Z",
          "complete",
          JSON.stringify({
            ...assessment,
            complexity_points: 3,
            expert_hours: { low: 2, central: 4, high: 6 },
          }),
          0,
          "{}",
          null,
        ),
    store,
  );
  return p;
}
const result = () =>
  analyzeDashboard(
    refreshEfficiency(store, "test"),
    efficiencyQuery.parse({ window: "all", timezone: "UTC", min_outcomes: 1 }),
  );
it("accepts Aider, Claude Code, Codex and arbitrary producers through one contract and groups the same models once per PR", async () => {
  const fixture = JSON.parse(
    fs.readFileSync(
      "contracts/agent-loop-telemetry/v1/examples/aider-architect-editor.json",
      "utf8",
    ),
  );
  seed(1);
  const file = path.join(temp.dir, "batch.json");
  fs.writeFileSync(file, JSON.stringify(fixture));
  vi.spyOn(console, "log").mockImplementation(() => {});
  expect(await importTelemetry(["import", "--file", file])).toBe(0);
  expect(await importTelemetry(["import", "--file", file])).toBe(0);
  for (const [i, producer] of [
    "claude-code",
    "codex",
    "my-custom-cli",
  ].entries()) {
    const n = i + 2;
    seed(n, n !== 4);
    const obs = fixture.observations.map((o: AgentLoopObservation) => ({
      ...o,
      event_id: `${producer}:${o.event_id}`,
      task_id: `${producer}:task`,
      episode_id: `${producer}:episode`,
      ...(o.run_id ? { run_id: `${producer}:${o.run_id}` } : {}),
      producer: { ...o.producer, name: producer },
      loop: { name: producer, version: "7" },
      payload: {
        ...o.payload,
        ...(o.payload.github
          ? { github: { repository_id: "42", pull_request: n } }
          : {}),
        ...(o.payload.arm
          ? { arm: { ...o.payload.arm, runtime: producer } }
          : {}),
      },
    }));
    expect(
      ingestAgentLoopBatch({ schema_version: "1.0", observations: obs }, store)
        .accepted,
    ).toBe(3);
  }
  const d = result();
  expect(d.task_comparison.models).toHaveLength(0);
  expect(d.task_comparison.workflows).toHaveLength(0);
  expect(d.task_comparison.combinations).toHaveLength(1);
  expect(d.task_comparison.combinations[0].cells[0]).toMatchObject({
    n: 4,
    successes: 3,
    failures: 1,
    known_cost: 8,
    cost_per_success: 8 / 3,
  });
  expect(d.totals.known_cost).toBe(8);
});
it.each(["claude", "codex"] as const)(
  "collects %s parent and subagent transcripts, links them to one PR and avoids replay duplication",
  (source) => {
    const p = seed(1),
      root = path.join(temp.dir, source);
    fs.mkdirSync(path.join(root, "session", "subagents"), { recursive: true });
    const cwd = path.join(temp.dir, "project");
    fs.mkdirSync(cwd);
    const at = "2026-11-01T12:00:00Z";
    for (const [i, role] of ["parent", "child"].entries()) {
      const model = `${source === "claude" ? "claude" : "gpt"}-example-${role}`;
      withStore(
        (db) =>
          upsertModelRate(db, {
            model,
            input_per_m: i + 1,
            output_per_m: i + 1,
            cache_read_per_m: 0,
            cache_write_per_m: 0,
            effective_date: "2026-01-01",
          }),
        store,
      );
      const records =
        source === "claude"
          ? [
              {
                type: "assistant",
                sessionId: role,
                cwd,
                requestId: role,
                timestamp: at,
                effort: "high",
                message: {
                  id: role,
                  model,
                  usage: { input_tokens: 1000000, output_tokens: 0 },
                },
              },
            ]
          : [
              {
                type: "session_meta",
                timestamp: at,
                payload: {
                  id: role,
                  cwd,
                  model_provider: "openai",
                  ...(i
                    ? {
                        source: {
                          subagent: {
                            thread_spawn: { parent_thread_id: "parent" },
                          },
                        },
                      }
                    : {}),
                },
              },
              { type: "turn_context", payload: { model, effort: "high" } },
              {
                type: "event_msg",
                timestamp: at,
                payload: {
                  type: "token_count",
                  info: {
                    total_token_usage: {
                      input_tokens: 1000000,
                      output_tokens: 0,
                      cached_input_tokens: 0,
                      reasoning_output_tokens: 0,
                    },
                  },
                },
              },
            ];
      fs.writeFileSync(
        path.join(
          root,
          "session",
          ...(i ? ["subagents"] : []),
          `${source === "codex" ? "rollout-" : ""}${role}.jsonl`,
        ),
        records.map((r) => JSON.stringify(r)).join("\n") + "\n",
      );
      addLink(
        {
          kind: "session",
          source_key: JSON.stringify([source, role]),
          delivery_id: p.id,
        },
        store,
      );
    }
    const scan = source === "claude" ? scanClaude : scanCodex;
    expect(scan({ root, storePath: store }).count).toBe(2);
    expect(scan({ root, storePath: store }).count).toBe(0);
    const d = result();
    expect(d.task_comparison.combinations).toHaveLength(1);
    expect(d.task_comparison.combinations[0].cells[0]).toMatchObject({
      n: 1,
      successes: 1,
      known_cost: 3,
      cost_per_success: 3,
    });
  },
);
