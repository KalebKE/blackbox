import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tmpDir } from "../../helpers/tmp";
import { agentLoopEvidenceSnapshot } from "@/lib/agent-loop/evidence";
import { agentLoopDashboardData } from "@/lib/agent-loop/dashboard";
import { ingestAgentLoopBatch } from "@/lib/agent-loop/ingest";
import { withStore } from "@/lib/store";

let tmp: { dir: string; cleanup: () => void };
let dbPath: string;

const producer = { name: "crew", version: "1", environment: "test" };
const loop = { name: "delivery", version: "1" };
const armA = {
  arm_id: "arm-a",
  model: "model-a",
  provider: "provider-a",
  effort: "medium",
  billing_plan_id: "plan-a",
  billing_mode: "subscription",
};
const armB = {
  arm_id: "arm-b",
  model: "model-b",
  provider: "provider-b",
  effort: "high",
  billing_plan_id: null,
  billing_mode: "metered",
};

function observation(
  eventName: string,
  eventId: string,
  taskId: string,
  episodeId: string,
  second: number,
  payload: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) {
  return {
    schema_version: "1.0",
    event_id: eventId,
    event_name: eventName,
    occurred_at: `2026-08-08T12:${String(Math.floor(second / 60)).padStart(2, "0")}:${String(second % 60).padStart(2, "0")}.000Z`,
    producer,
    loop,
    task_id: taskId,
    episode_id: episodeId,
    attributes: {},
    payload,
    ...extra,
  };
}

function routedEpisode(index: number) {
  const task = `task-${index}`;
  const episode = `${task}:1`;
  const prefix = `evt-${index}`;
  const firstRun = `run-${index}-a`;
  const finalRun = `run-${index}-b`;
  const success = index < 5;
  return [
    observation("agent_loop.task.admitted", `${prefix}-admit`, task, episode, 0, {
      repo: "app",
      task_type: "fix",
    }),
    observation(
      "agent_loop.route.decided",
      `${prefix}-route`,
      task,
      episode,
      1,
      {
        selected: armA,
        candidates: [
          { ...armA, eligible: true, selection_probability: 0.5 },
          { ...armB, eligible: true, selection_probability: 0.5 },
        ],
        selection_probability: 0.5,
        policy: { name: "pareto-explore", version: "1" },
        budgets: { cost_usd: 3.5, total_tokens: 100 },
      },
      { stage: "implementing" },
    ),
    observation(
      "agent_loop.run.completed",
      `${prefix}-run-a`,
      task,
      episode,
      2,
      {
        arm: armA,
        status: "failed",
        duration_ms: 100,
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          cache_read_tokens: 4,
          reasoning_tokens: 2,
          tool_calls: 1,
        },
        costs: { charged_usd: 0.1, marginal_usd: 0, api_equivalent_usd: 1 },
      },
      { run_id: firstRun, stage: "implementing" },
    ),
    observation(
      "agent_loop.evaluation.recorded",
      `${prefix}-eval-first`,
      task,
      episode,
      3,
      { verdict: "fail" },
      { run_id: firstRun, stage: "review" },
    ),
    observation(
      "agent_loop.run.completed",
      `${prefix}-run-b`,
      task,
      episode,
      4,
      {
        arm: armB,
        status: "completed",
        duration_ms: 200,
        usage: {
          input_tokens: 20,
          output_tokens: 10,
          cache_write_tokens: 6,
          cache_write_1h_tokens: 2,
          reasoning_tokens: 3,
          tool_calls: 2,
        },
        costs: { charged_usd: 0.2, marginal_usd: 0.2, api_equivalent_usd: 2 },
      },
      { run_id: finalRun, stage: "implementing" },
    ),
    observation(
      "agent_loop.evaluation.recorded",
      `${prefix}-eval-retry`,
      task,
      episode,
      5,
      { verdict: "pass" },
      { run_id: finalRun, stage: "review" },
    ),
    observation(
      "agent_loop.task.completed",
      `${prefix}-complete`,
      task,
      episode,
      6,
      { status: success ? "merged" : "failed", success },
      { run_id: finalRun, stage: "completed" },
    ),
    observation(
      "agent_loop.quality.updated",
      `${prefix}-quality`,
      task,
      episode,
      7,
      { quality: { clean: success, reworked: !success } },
      { run_id: finalRun },
    ),
  ];
}

beforeEach(() => {
  tmp = tmpDir("agent-loop-evidence");
  dbPath = path.join(tmp.dir, "store.db");
});

afterEach(() => tmp.cleanup());

describe("agent loop routing evidence", () => {
  it("charges every retry and outcome to the initial route arm", () => {
    const observations = Array.from({ length: 5 }, (_, index) => routedEpisode(index + 1)).flat();
    const result = ingestAgentLoopBatch({ schema_version: "1.0", observations }, dbPath);
    expect(result).toMatchObject({ accepted: 40, rejected_count: 0 });

    const snapshot = agentLoopEvidenceSnapshot({ window: "all" }, dbPath);
    expect(snapshot.attribution.policy).toBe("initial_route_decision");
    expect(snapshot.coverage).toMatchObject({ routed_episodes: 5, observational_episodes: 0 });
    const evidence = snapshot.arms.find((row) => row.arm_id === "arm-a");
    expect(evidence).toMatchObject({
      evidence_basis: "routed",
      episodes: 5,
      routed_episodes: 5,
      decisions: 5,
      runs: 10,
      completed_runs: 10,
      outcomes: 5,
      successes: 4,
      failures: 1,
      success_rate: 0.8,
      quality_settled: 5,
      quality_clean: 4,
      clean_rate: 0.8,
      first_pass_evaluations: 5,
      first_pass_passes: 0,
      first_pass_rate: 0,
      mean_episode_duration_ms: 300,
      reliable: true,
      tokens: {
        input: 150,
        output: 75,
        cache_read: 20,
        cache_write: 30,
        cache_write_1h: 10,
        reasoning: 25,
        total: 225,
      },
      costs: {
        charged: { total_usd: 1.5, failure_usd: 0.3, per_success_usd: 0.375 },
        marginal: { total_usd: 1, failure_usd: 0.2, per_success_usd: 0.25 },
        api_equivalent: { total_usd: 15, failure_usd: 3, per_success_usd: 3.75 },
      },
    });
    expect(evidence?.execution_arms).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ arm_id: "arm-a", runs: 5, final_runs: 0 }),
        expect.objectContaining({ arm_id: "arm-b", runs: 5, final_runs: 5 }),
      ]),
    );
    expect(snapshot.arms.some((row) => row.arm_id === "arm-b")).toBe(false);
    expect(snapshot.frontiers.charged).toContain("arm-a");

    const dashboard = agentLoopDashboardData({ window: "all" }, dbPath);
    expect(dashboard.health).toMatchObject({
      observations: 40,
      incomplete_episodes: 0,
      missing_route_episodes: 0,
      capped_failures: 1,
      expensive_failures: 1,
    });
    expect(dashboard.expensive_failures[0]).toMatchObject({
      task_id: "task-5",
      initial_arm_id: "arm-a",
      final_arm_id: "arm-b",
      cap_usd: 3.5,
      consumed_usd: 3,
      comparison_basis: "api_equivalent_usd",
      runs: 2,
      tokens: 45,
    });
    expect(dashboard.expensive_failures[0].cap_ratio).toBeCloseTo(3 / 3.5);
    expect(dashboard.recent_decisions).toHaveLength(5);
    expect(dashboard.recent_decisions[0]).toMatchObject({
      initial: true,
      policy: { name: "pareto-explore", version: "1" },
      selection_probability: 0.5,
    });
    expect(dashboard.recent_decisions[0].candidates).toHaveLength(2);
  });

  it("marks earliest-run fallback as observational rather than routed", () => {
    const observations = [
      observation("agent_loop.task.admitted", "obs-admit", "obs", "obs:1", 0, {
        repo: "app",
        task_type: "fix",
      }),
      observation(
        "agent_loop.run.completed",
        "obs-run",
        "obs",
        "obs:1",
        1,
        { arm: armB, status: "completed", costs: { charged_usd: 0.2 } },
        { run_id: "obs-run-1", stage: "implementing" },
      ),
      observation(
        "agent_loop.task.completed",
        "obs-complete",
        "obs",
        "obs:1",
        2,
        { status: "merged", success: true },
        { run_id: "obs-run-1" },
      ),
    ];
    expect(ingestAgentLoopBatch({ schema_version: "1.0", observations }, dbPath)).toMatchObject({
      accepted: 3,
    });
    const snapshot = agentLoopEvidenceSnapshot({ window: "all" }, dbPath);
    expect(snapshot.coverage).toMatchObject({
      routed_episodes: 0,
      observational_episodes: 1,
      unattributed_episodes: 0,
    });
    expect(snapshot.arms[0]).toMatchObject({
      arm_id: "arm-b",
      evidence_basis: "observational",
      routed_episodes: 0,
      observational_episodes: 1,
      decisions: 0,
    });
  });

  it("preserves a producer-native repo_id for generic evidence filters", () => {
    const observations = routedEpisode(9);
    observations[0] = {
      ...observations[0],
      attributes: { repo_id: "app" },
      payload: { task_type: "fix" },
    };

    expect(
      ingestAgentLoopBatch({ schema_version: "1.0", observations }, dbPath),
    ).toMatchObject({ accepted: 8, rejected_count: 0 });
    expect(agentLoopEvidenceSnapshot({ window: "all", repo: "app" }, dbPath).coverage.tasks).toBe(
      1,
    );
    expect(
      agentLoopEvidenceSnapshot({ window: "all", repo: "different" }, dbPath).coverage.tasks,
    ).toBe(0);
  });

  it("filters exact opaque provider/model/runtime identities and excludes legacy nil arms", () => {
    const identities = [
      { arm_id: "moonshot/kimi", provider: "moonshot", model: "kimi", runtime: "claude-code" },
      { arm_id: "zhipu/glm", provider: "zhipu", model: "glm", runtime: "codex" },
      { arm_id: "deepseek/deepseek", provider: "deepseek", model: "deepseek", runtime: "opencode" },
      {
        arm_id: "future-litellm-provider/future-model",
        provider: "future-litellm-provider",
        model: "future/model-v9",
        runtime: "future-runtime-v3",
      },
    ];
    const episodes = identities.flatMap((identity, index) => {
      const rows = routedEpisode(20 + index);
      const route = rows[1];
      route.payload = {
        ...route.payload,
        selected: { ...identity, effort: "opaque-effort" },
      };
      const firstRun = rows[2];
      firstRun.payload = {
        ...firstRun.payload,
        arm: { ...identity, effort: "opaque-effort" },
      };
      return rows;
    });
    const legacy = routedEpisode(30);
    legacy[1].payload = {
      ...legacy[1].payload,
      selected: { arm_id: "unknown", model: "nil", provider: "legacy" },
    };
    expect(
      ingestAgentLoopBatch(
        { schema_version: "1.0", observations: [...episodes, ...legacy] },
        dbPath,
      ),
    ).toMatchObject({ accepted: 40, rejected_count: 0 });

    for (const identity of identities) {
      const snapshot = agentLoopEvidenceSnapshot(
        {
          window: "all",
          provider: identity.provider,
          model: identity.model,
          runtime: identity.runtime,
        },
        dbPath,
      );
      expect(snapshot.coverage.tasks).toBe(1);
      expect(snapshot.arms).toHaveLength(1);
      expect(snapshot.arms[0]).toMatchObject(identity);
    }
    const all = agentLoopEvidenceSnapshot({ window: "all" }, dbPath);
    expect(all.coverage).toMatchObject({ tasks: 5, unattributed_episodes: 1 });
    expect(all.arms.some((arm) => arm.arm_id === "unknown")).toBe(false);
    expect(all.frontiers.charged).not.toContain("unknown");
    expect(agentLoopDashboardData({ window: "all" }, dbPath).health).toMatchObject({
      legacy_identity_decisions: 1,
    });

    withStore((db) => {
      db.prepare(
        `INSERT INTO agent_loop_transport_receipts
          (receipt_id,signal,transport,content_type,received_at,records_received)
         VALUES ('filter-transport','logs','otlp_http_protobuf','application/x-protobuf',?,1)`,
      ).run("2026-08-08T12:00:00.000Z");
      db.prepare(
        `INSERT INTO agent_loop_transport_records
          (receipt_id,record_index,signal,transport,event_id,status,attributes_json)
         VALUES ('filter-transport',0,'logs','otlp_http_protobuf',?,'accepted','{}')`,
      ).run("evt-23-route");
    }, dbPath);
    expect(
      agentLoopEvidenceSnapshot(
        { window: "all", transport: "otlp_http_protobuf" },
        dbPath,
      ).arms[0],
    ).toMatchObject({ provider: "future-litellm-provider", model: "future/model-v9" });
    expect(
      agentLoopEvidenceSnapshot(
        { window: "all", transport: "some_future_transport" },
        dbPath,
      ).coverage.tasks,
    ).toBe(0);
  });

  it("keeps the warm filtered dashboard under 250ms with a large unrelated projection", () => {
    withStore((db) => {
      db.transaction(() => {
        const insertTask = db.prepare(
          `INSERT INTO agent_loop_tasks
            (task_id,episode_id,occurred_at,loop_name,repo,task_type,
             route_event_id,route_arm_id,route_model,route_provider,route_runtime,
             route_stage,attributes_json,payload_json)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?, '{}', '{}')`,
        );
        for (let index = 0; index < 8_000; index += 1) {
          insertTask.run(
            `bulk-${index}`,
            `bulk-${index}:1`,
            "2026-08-08T12:00:00.000Z",
            "bulk-loop",
            "unrelated-repo",
            "bulk",
            null,
            null,
            null,
            null,
            null,
            null,
          );
        }
        insertTask.run(
          "perf-target",
          "perf-target:1",
          "2026-08-08T12:00:00.000Z",
          "delivery",
          "target-repo",
          "fix",
          "perf-route",
          "perf-arm",
          "perf-model",
          "future-litellm-provider",
          "perf-runtime",
          "implementing",
        );
        db.prepare(
          `INSERT INTO agent_loop_decisions
            (event_id,occurred_at,task_id,episode_id,arm_id,model,provider,runtime,
             stage,selection_probability,candidates_json,budgets_json,payload_json)
           VALUES (?,?,?,?,?,?,?,?,?,?, '[]', '{}', '{}')`,
        ).run(
          "perf-route",
          "2026-08-08T12:00:01.000Z",
          "perf-target",
          "perf-target:1",
          "perf-arm",
          "perf-model",
          "future-litellm-provider",
          "perf-runtime",
          "implementing",
          1,
        );
      })();
    }, dbPath);

    const filters = { window: "all" as const, repo: "target-repo" };
    agentLoopDashboardData(filters, dbPath);
    const started = performance.now();
    const dashboard = agentLoopDashboardData(filters, dbPath);
    const elapsed = performance.now() - started;
    expect(dashboard.evidence.coverage.tasks).toBe(1);
    expect(dashboard.recent_decisions).toHaveLength(1);
    expect(elapsed).toBeLessThan(250);
  });
});
