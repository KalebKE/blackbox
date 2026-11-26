import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tmpDir } from "../../helpers/tmp";
import { ingestAgentLoopBatch } from "@/lib/agent-loop/ingest";
import { insertUsageEvents, upsertModelRate, withStore } from "@/lib/store";
import { assessmentHash, assessorConfiguration } from "@/lib/deliveries/assessor";
import { addLink, recordVerification, saveSnapshot, setGroup, recordSessionContexts, preferNativeCosts } from "@/lib/deliveries/ledger";
import { deliveryDashboard, verifyDelivery, workflowHash } from "@/lib/deliveries/economics";
import { assessment, cfg, evidence, observation, pr } from "./fixtures";

let temp: ReturnType<typeof tmpDir>, store: string;
beforeEach(() => { temp = tmpDir("delivery-economics"); store = path.join(temp.dir, "store.db"); vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-10T12:00:00Z")); });
afterEach(() => { vi.useRealTimers(); temp.cleanup(); });
function seedAssessment(id = pr().id, members = [pr()], config = assessorConfiguration(cfg)) {
  withStore(db => db.prepare("INSERT INTO delivery_assessments VALUES (?,?,?,?,?,?,?,?,?,?)").run(`a:${id}:${config}`, id, assessmentHash(members), config, "2026-11-10T01:00:00Z", "complete", JSON.stringify(assessment), .01, "{}", null), store);
}
function runs(costs: (number | null)[], models = costs.map(() => "model-a")) {
  const obs = [observation("admit", "agent_loop.task.admitted", { github: { repository_id: "42", pull_request: 1 } }),
    ...costs.map((cost, i) => observation(`run:${i}`, "agent_loop.run.completed", { status: i ? "success" : "failed", arm: { arm_id: models[i], model: models[i], runtime: "harness-v1" }, costs: cost === null ? {} : { charged_usd: cost, api_equivalent_usd: cost } }, { run_id: `run:${i}` }))];
  expect(ingestAgentLoopBatch({ schema_version: "1.0", observations: obs }, store).accepted).toBe(obs.length);
}

describe("verification", () => {
  it("requires independent gates and cannot infer human absence from a green PR", () => {
    expect(verifyDelivery(pr(), [], cfg).tier).toBe("unverified");
    expect(verifyDelivery(pr(), [evidence(pr(), { intervention_level: null })], cfg).tier).toBe("unverified");
    expect(verifyDelivery(pr(), [evidence()], cfg).tier).toBe("verified-clean");
  });
  it("refuses stale CI, incomplete survival, and non-delivery branches", () => {
    expect(verifyDelivery(pr(), [evidence(pr(), { revision: "d".repeat(40) })], cfg).tier).toBe("unverified");
    expect(verifyDelivery(pr(1, { audit_complete: false }), [evidence()], cfg).tier).toBe("unverified");
    expect(verifyDelivery(pr(1, { base_branch: "release" }), [evidence()], cfg).tier).toBe("unverified");
    expect(verifyDelivery(pr(), [evidence()], cfg, Date.parse("2026-11-03T00:00:00Z")).tier).toBe("pending");
  });
  it("accepts survival observed by the git pass in place of a post-window API audit", () => {
    const observed = pr(1, { audit_complete: true, synced_at: "2026-11-02T00:00:00.000Z", survival_observed_through: "2026-11-08T00:00:00.000Z" });
    expect(verifyDelivery(observed, [evidence(observed)], cfg).tier).toBe("verified-clean");
    const partial = pr(1, { audit_complete: true, synced_at: "2026-11-02T00:00:00.000Z", survival_observed_through: "2026-11-05T00:00:00.000Z" });
    expect(verifyDelivery(partial, [evidence(partial)], cfg).reasons).toContain("Survival observation is incomplete");
  });
  it("keeps corrective prompts and human edits separate; newer commits do not erase assistance", () => {
    expect(verifyDelivery(pr(), [evidence(pr(), { intervention_level: 1 })], cfg).tier).toBe("assisted-prompt");
    expect(verifyDelivery(pr(), [evidence(pr(), { event_id: "old", revision: "d".repeat(40), intervention_level: 2, occurred_at: "2026-11-09T00:00:00Z" }), evidence()], cfg).tier).toBe("assisted-code");
  });
  it("rejects failed gates, linked regressions, and closed-unmerged PRs", () => {
    expect(verifyDelivery(pr(), [evidence(pr(), { test_integrity: "fail" })], cfg).tier).toBe("failed");
    expect(verifyDelivery(pr(1, { regression_refs: ["https://github.com/acme/app/issues/9"] }), [evidence()], cfg).tier).toBe("failed");
    expect(verifyDelivery(pr(1, { merged_at: null, merge_sha: null }), [], cfg).tier).toBe("failed");
  });
});

describe("failure-inclusive economics", () => {
  it('uses audited native counters once while retaining independent exports and invalidating proof for new runs',()=>{
    saveSnapshot(pr(),store);runs([7]);
    withStore(db=>insertUsageEvents(db,[{dedup_key:'native-audit',source:'claude',session_id:'s',model:'model-a',input_tokens:100,ts:'2026-10-31T00:00:00Z',cost_usd_reported:7}]),store);
    addLink({kind:'session',source_key:'["claude","s"]',delivery_id:pr().id},store);
    expect(deliveryDashboard({storePath:store,cfg}).deliveries[0].costs.charged_usd.total_usd).toBe(14);
    preferNativeCosts({task_id:'task',episode_id:'episode',run_count:1,native_input_tokens:100,native_output_tokens:10,proof_hash:'audited-counter-identities'},store);
    expect(deliveryDashboard({storePath:store,cfg}).deliveries[0].costs.charged_usd.total_usd).toBe(7);
    ingestAgentLoopBatch({schema_version:'1.0',observations:[observation('independent','agent_loop.run.completed',{github:{repository_id:'42',pull_request:1},status:'success',costs:{charged_usd:3}},{task_id:'independent',episode_id:'other',run_id:'independent'})]},store);
    expect(deliveryDashboard({storePath:store,cfg}).deliveries[0].costs.charged_usd.total_usd).toBe(10);
    ingestAgentLoopBatch({schema_version:'1.0',observations:[observation('new-run','agent_loop.run.started',{},{run_id:'new-run'})]},store);
    expect(deliveryDashboard({storePath:store,cfg}).deliveries[0].costs.charged_usd.total_usd).toBeNull();
  });
  it("uses explicit request context over whole-session guesses without duplicating spend",()=>{
    const first=pr(),second=pr(2,{head_sha:'d'.repeat(40),commits:['d'.repeat(40)]});saveSnapshot(first,store);saveSnapshot(second,store);
    withStore(db=>insertUsageEvents(db,[{dedup_key:'request:1',source:'claude',session_id:'long-session',model:'opus',input_tokens:1e6,ts:'2026-11-01T00:00:00Z',cost_usd_reported:2},{dedup_key:'request:2',source:'claude',session_id:'long-session',model:'opus',input_tokens:1e6,ts:'2026-11-01T01:00:00Z',cost_usd_reported:3},{dedup_key:'unbound',source:'claude',session_id:'long-session',model:'opus',ts:'2026-11-01T02:00:00Z',cost_usd_reported:5}]),store);
    addLink({kind:'session',source_key:'["claude","long-session"]',delivery_id:first.id},store);
    addLink({kind:'usage-event',source_key:'request:1',delivery_id:first.id},store);addLink({kind:'usage-event',source_key:'request:2',delivery_id:second.id},store);
    recordSessionContexts([{source_key:'["claude","long-session"]',urls:[first.url,second.url]}],store);
    const d=deliveryDashboard({storePath:store,cfg});expect(d.deliveries.find(f=>f.id===first.id)?.costs.charged_usd.total_usd).toBe(2);expect(d.deliveries.find(f=>f.id===second.id)?.costs.charged_usd.total_usd).toBe(3);expect(d.coverage.unallocated.charged_usd.known_usd).toBe(5);
    expect(d.spend.reduce((sum,r)=>sum+r.costs.charged_usd.known_usd,0)).toBe(10);
  });
  it("keeps conflicting request links ambiguous",()=>{
    saveSnapshot(pr(),store);saveSnapshot(pr(2),store);withStore(db=>insertUsageEvents(db,[{dedup_key:'request',source:'claude',session_id:'s',model:'opus',ts:'2026-11-01T00:00:00Z',cost_usd_reported:7}]),store);
    for(const n of [1,2])addLink({kind:'usage-event',source_key:'request',delivery_id:pr(n).id},store);
    const d=deliveryDashboard({storePath:store,cfg});expect(d.coverage.unallocated.charged_usd.known_usd).toBe(7);expect(d.deliveries.every(f=>f.costs.charged_usd.known_usd===0)).toBe(true);
  });

  it("inherits complete named workflow identity from admission and keeps conflicting definitions incomplete",()=>{
    saveSnapshot(pr(),store);const configuration={stages:['implement','verify'],model:'model-a',policy_version:'1'};
    const w={id:'pipeline',name:'My pipeline',version:'1',configuration};const reference={id:w.id,version:w.version,configuration_hash:workflowHash(configuration)};
    ingestAgentLoopBatch({schema_version:'1.0',observations:[observation('named-admit','agent_loop.task.admitted',{github:{repository_id:'42',pull_request:1},workflow:reference}),observation('named-run','agent_loop.run.completed',{status:'success',arm:{arm_id:'model-a',model:'model-a'},costs:{charged_usd:2}},{run_id:'named-run'})]},store);
    const named=deliveryDashboard({storePath:store,cfg:{...cfg,workflows:[w]}}).deliveries[0];expect(named.workflow_complete).toBe(true);expect(named.workflow_label).toContain('My pipeline @ 1');expect(named.workflow_identity).toEqual(reference);expect(named.workflow_signature).toBeTruthy();
    const mismatch=deliveryDashboard({storePath:store,cfg:{...cfg,workflows:[{...w,configuration:{...configuration,policy_version:'2'}}]}}).deliveries[0];expect(mismatch.workflow_complete).toBe(false);expect(mismatch.workflow_identity).toBeUndefined();
  });
  it("preserves captured billing modes across retries without inferring native billing", () => {
    saveSnapshot(pr(), store);
    const obs = [observation("billing-admit", "agent_loop.task.admitted", { github: { repository_id: "42", pull_request: 1 } }),
      ...["metered", "subscription", "local"].map((billing_mode, i) => observation(`billing-${i}`, "agent_loop.run.completed", {
        status: "success", arm: { arm_id: "a", model: "model-a", provider: "openrouter", ...(billing_mode === "local" ? { billing_mode } : {}) },
        costs: { charged_usd: 2, api_equivalent_usd: 2, ...(billing_mode !== "local" ? { billing_mode } : {}) },
      }, { run_id: `billing-${i}` }))];
    expect(ingestAgentLoopBatch({ schema_version: "1.0", observations: obs }, store).accepted).toBe(4);
    const d = deliveryDashboard({ storePath: store, cfg }).deliveries[0];
    expect(d.execution[0].billing_modes.sort()).toEqual(["local", "metered", "subscription"]);
    expect(d.costs.charged_usd.total_usd).toBe(6);
  });
  it("includes all retries and preserves mixed workflows without fractional credit", () => {
    saveSnapshot(pr(), store); seedAssessment(); recordVerification(evidence(), store); runs([2, 8], ["cheap", "frontier"]);
    const data = deliveryDashboard({ storePath: store, cfg });
    expect(data.deliveries[0]).toMatchObject({ mixed: true, tier: "verified-clean", costs: { charged_usd: { total_usd: 10 } } });
    expect(data.comparisons).toHaveLength(1);
    expect(data.comparisons[0]).toMatchObject({ attempts: 1, cost_per_clean: 10, cost_per_expert_hour: 10, sizing_range: [5, 20] });
  });
  it("includes abandoned task costs in its comparable cohort", () => {
    saveSnapshot(pr(), store); seedAssessment(); recordVerification(evidence(), store); runs([2, 8]);
    const failed = pr(2, { merged_at: null, merge_sha: null, head_sha: "d".repeat(40), commits: ["d".repeat(40)] });
    saveSnapshot(failed, store); seedAssessment(failed.id, [failed]);
    ingestAgentLoopBatch({ schema_version: "1.0", observations: [observation("failed", "agent_loop.run.completed", { github: { repository_id: "42", pull_request: 2 }, status: "abandoned", arm: { arm_id: "model-a", model: "model-a", runtime: "harness-v1" }, costs: { charged_usd: 5 } }, { task_id: "failed", episode_id: "failed", run_id: "failed" })] }, store);
    const c = deliveryDashboard({ storePath: store, cfg }).comparisons[0];
    expect(c).toMatchObject({ attempts: 2, clean_rate: .5, cost_per_clean: 15, cost_per_expert_hour: 15 });
  });
  it("keeps unknown run prices unknown instead of using projection zero defaults", () => {
    saveSnapshot(pr(), store); seedAssessment(); recordVerification(evidence(), store); runs([2, null]);
    const data = deliveryDashboard({ storePath: store, cfg });
    expect(data.deliveries[0].costs.charged_usd).toMatchObject({ known_usd: 2, total_usd: null, missing_records: 1 });
    expect(data.comparisons[0].cost_per_clean).toBeNull();
  });
  it('keeps the known Skeleton Crew missing-meter fallback unknown while allowing independently reported free usage',()=>{
    saveSnapshot(pr(),store);saveSnapshot(pr(2),store);
    const payload={github:{repository_id:'42',pull_request:1},status:'success',arm:{arm_id:'unmetered',model:'unmetered'},usage:{input_tokens:0,output_tokens:0,cache_read_tokens:0,cache_write_tokens:0,reasoning_tokens:0,total_tokens:0},costs:{charged_usd:0,marginal_usd:0,api_equivalent_usd:0}};
    const producer={name:'skeleton-crew',version:'1',environment:'test'};
    const observations=[observation('crew-task','agent_loop.task.admitted',{github:payload.github},{producer}),observation('crew-zero','agent_loop.run.completed',payload,{producer,run_id:'crew-zero'}),observation('free-task','agent_loop.task.admitted',{github:{repository_id:'42',pull_request:2}},{task_id:'free',episode_id:'free'}),observation('free-run','agent_loop.run.completed',{...payload,github:{repository_id:'42',pull_request:2}},{task_id:'free',episode_id:'free',run_id:'free'})];
    expect(ingestAgentLoopBatch({schema_version:'1.0',observations},store).accepted).toBe(4);
    const d=deliveryDashboard({storePath:store,cfg});
    expect(d.deliveries.find(p=>p.id===pr().id)?.costs.api_equivalent_usd).toMatchObject({known_usd:0,total_usd:null,missing_records:1});
    expect(d.deliveries.find(p=>p.id===pr(2).id)?.costs.api_equivalent_usd.total_usd).toBe(0);
  });
  it("links native sessions, preserves partial known spend, and uses dated exact rates", () => {
    saveSnapshot(pr(), store); seedAssessment(); recordVerification(evidence(), store);
    withStore(db => {
      insertUsageEvents(db, [{ dedup_key: "n1", source: "cli", session_id: "s", model: "local", input_tokens: 1e6, ts: "2026-11-01T00:00:00Z", cost_usd_reported: 2 }, { dedup_key: "n2", source: "cli", session_id: "s", model: "local", input_tokens: 1e6, ts: "2026-11-01T01:00:00Z" }]);
      for (const [date, rate] of [["2026-01-01", 3], ["2026-11-02", 9]] as const) upsertModelRate(db, { model: "local", input_per_m: rate, output_per_m: rate, cache_read_per_m: rate, cache_write_per_m: rate, effective_date: date });
    }, store);
    addLink({ kind: "session", source_key: '["cli","s"]', delivery_id: pr().id }, store);
    const d = deliveryDashboard({ storePath: store, cfg }).deliveries[0];
    expect(d.costs.charged_usd).toMatchObject({ total_usd: null, known_usd: 2, missing_records: 1 });
    expect(d.costs.api_equivalent_usd.total_usd).toBe(6);
  });
  it("deduplicates explicitly mirrored sessions only after all canonical runs complete", () => {
    saveSnapshot(pr(), store);
    withStore(db => insertUsageEvents(db, [{ dedup_key: "native", source: "cli", session_id: "s", model: "a", cost_usd_reported: 7 }]), store);
    addLink({ kind: "session", source_key: '["cli","s"]', delivery_id: pr().id }, store);
    const obs = [observation("admit", "agent_loop.task.admitted", { github: { repository_id: "42", pull_request: 1 }, replaces_local_sessions: [{ source: "cli", session_id: "s" }] }),
      observation("run-start", "agent_loop.run.started", { arm: { arm_id: "a", model: "a", runtime: "cli" } }, { run_id: "r" }),
      observation("done", "agent_loop.task.completed", { status: "success", success: true })];
    expect(ingestAgentLoopBatch({ schema_version: "1.0", observations: obs }, store).accepted).toBe(3);
    expect(deliveryDashboard({ storePath: store, cfg }).deliveries[0].costs.charged_usd.known_usd).toBe(7);
    expect(ingestAgentLoopBatch({ schema_version: "1.0", observations: [observation("run-done", "agent_loop.run.completed", { status: "success", arm: { arm_id: "a", model: "a", runtime: "cli" }, costs: { charged_usd: 7 } }, { run_id: "r" })] }, store).accepted).toBe(1);
    expect(deliveryDashboard({ storePath: store, cfg }).deliveries[0].costs.charged_usd).toMatchObject({ total_usd: 7, records: 1 });
  });
  it("leaves ambiguous sessions unallocated until their PRs are explicitly grouped", () => {
    const p2 = pr(2, { head_sha: "d".repeat(40), commits: ["d".repeat(40)] });
    saveSnapshot(pr(), store); saveSnapshot(p2, store);
    withStore(db => insertUsageEvents(db, [{ dedup_key: "native", source: "cli", session_id: "s", model: "a", cost_usd_reported: 7 }]), store);
    for (const id of [pr().id, p2.id]) addLink({ kind: "session", source_key: '["cli","s"]', delivery_id: id }, store);
    expect(deliveryDashboard({ storePath: store, cfg }).coverage.unallocated.charged_usd.known_usd).toBe(7);
    setGroup({ group_id: "group:task", delivery_ids: [pr().id, p2.id] }, store);
    seedAssessment("group:task", [pr(), p2]); recordVerification(evidence(), store); recordVerification(evidence(p2), store);
    const data = deliveryDashboard({ storePath: store, cfg });
    expect(data.deliveries).toHaveLength(1); expect(data.comparisons[0].verified_hours).toBe(1); expect(data.comparisons[0].cost_per_clean).toBe(7);
  });
  it("isolates assessor versions and invalidates sizing when the patch changes", () => {
    saveSnapshot(pr(), store); seedAssessment(); runs([1]);
    expect(deliveryDashboard({ storePath: store, cfg, configuration: "another-assessor" }).coverage.assessed).toBe(0);
    saveSnapshot(pr(1, { head_sha: "e".repeat(40), updated_at: "2026-11-02T00:00:00Z" }), store);
    expect(deliveryDashboard({ storePath: store, cfg }).coverage.assessed).toBe(0);
  });
});
