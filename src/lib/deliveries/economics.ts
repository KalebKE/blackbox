import { survivalObservedThrough } from "./survival";
import { billingMode, type BillingMode } from "./execution-dimensions";
import { wilsonInterval } from '../statistics';
import { containsCredential } from './fixed-assessor';
import type Database from "better-sqlite3";
import { allModelRates, getOffset, withStore } from "../store";
import { costFromRates } from "../rates";
import { deliveryConfig, type DeliveryConfig } from "./config";
import { assessmentHash, assessorConfiguration, type AssessmentRow } from "./assessor";
import { groupMembers, hash } from "./ledger";
import { assessmentSchema, deliveryId, effortBand, githubReferenceSchema, type Assessment, type PullRequestSnapshot, type Verification } from "./types";

export function workflowHash(configuration:Record<string,unknown>):string {
  if(containsCredential(JSON.stringify(configuration)))throw new Error('Workflow configuration contains credential material');
  function canonical(v:unknown):unknown {if(Array.isArray(v))return v.map(canonical);if(v&&typeof v==='object')return Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b)).map(([k,x])=>{if(/(?:secret|password|api[_-]?key|token)$/i.test(k)&&typeof x==='string'&&!x.startsWith('env:'))throw new Error('Workflow definitions must use environment references for credentials');return [k,canonical(x)];}));return v;}
  return hash(canonical(configuration));
}
function workflowReference(v:unknown):{id:string;version:string;configuration_hash:string}|undefined{const w=v as Record<string,unknown>|undefined;return w&&typeof w.id==='string'&&typeof w.version==='string'&&typeof w.configuration_hash==='string'?{id:w.id,version:w.version,configuration_hash:w.configuration_hash}:undefined;}
type ObjectValue = Record<string, unknown>;
function object(v: unknown): ObjectValue { return v && typeof v === "object" && !Array.isArray(v) ? v as ObjectValue : {}; }
function money(v: unknown): number | null { return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null; }
export type CostBasis = "charged_usd" | "marginal_usd" | "api_equivalent_usd";
export interface CostRecord { billing_mode?: BillingMode; id: string; groups: string[]; arm: string; day?: string | null; count: number; charged_usd: number | null; marginal_usd: number | null; api_equivalent_usd: number | null; workflow?: {id:string;version:string;configuration_hash:string}; observed_loop?: string; known?: Partial<Record<CostBasis, number>>; missing?: Partial<Record<CostBasis, number>> }
export interface CostTotal { known_usd: number; missing_records: number; records: number; total_usd: number | null }
export function totalCost(rows: CostRecord[], basis: CostBasis): CostTotal {
  const known = rows.reduce((sum, r) => sum + (r[basis] ?? r.known?.[basis] ?? 0), 0);
  const missing = rows.filter(r => r[basis] === null).reduce((sum, r) => sum + (r.missing?.[basis] ?? r.count), 0);
  return { known_usd: known, missing_records: missing, records: rows.reduce((sum, r) => sum + r.count, 0), total_usd: rows.length && !missing ? known : null };
}
function armIdentity(arm: ObjectValue): string {
  return JSON.stringify([arm.provider ?? null, arm.model ?? "unknown", arm.runtime ?? arm.agent ?? "unknown", arm.effort ?? null,
    arm.scaffold_version ?? null, arm.prompt_profile_version ?? null, arm.tool_profile_version ?? null, arm.policy_version ?? null]);
}
export function armLabel(key: string): string {
  const [provider, model, runtime, effort, scaffold] = JSON.parse(key);
  return [provider, model, runtime, effort, scaffold].filter(Boolean).join(" / ");
}

/** All retry costs are retained. Link uncertainty never becomes fractional value credit. */
export function costRecords(db: Database.Database, groups: Map<string, PullRequestSnapshot[]>): CostRecord[] {
  const nativePreferred=new Set<string>();
  for(const row of db.prepare("SELECT payload_json FROM delivery_events WHERE kind='native-cost-preference'").all() as {payload_json:string}[]){
    const p=JSON.parse(row.payload_json);const totals=db.prepare('SELECT COUNT(*) n,SUM(completed_event_id IS NULL) incomplete,COALESCE(SUM(input_tokens),0) input,COALESCE(SUM(output_tokens),0) output FROM agent_loop_runs WHERE task_id=? AND episode_id=?').get(p.task_id,p.episode_id) as {n:number;incomplete:number;input:number;output:number};
    if(totals.n===p.run_count&&totals.input<=p.native_input_tokens&&totals.output<=(p.covered_export_output_tokens??p.native_output_tokens))nativePreferred.add(JSON.stringify([p.task_id,p.episode_id]));
  }
  const prToGroup = new Map<string, string>(), refs = new Map<string, Set<string>>();
  function ref(key: string, group: string): void { const set = refs.get(key) ?? new Set(); set.add(group); refs.set(key, set); }
  for (const [group, members] of groups) for (const p of members) {
    prToGroup.set(p.id, group);
    for (const key of [p.id, p.url, `${p.repo}#${p.number}`]) ref(key, group);
    for (const sha of [...p.commits, ...(p.merge_sha ? [p.merge_sha] : [])]) {
      ref(`${p.repo}@${sha}`, group); ref(`${p.repo.split("/").pop()}@${sha.slice(0, 12)}`, group);
    }
  }
  const links = new Map<string, Set<string>>();
  for (const l of db.prepare("SELECT * FROM delivery_links").all() as { kind: string; source_key: string; delivery_id: string }[]) {
    if(l.kind==='usage-event')continue;
    const group = prToGroup.get(l.delivery_id);
    if (group && l.kind === "work-ref") ref(l.source_key, group);
    if (group) { const key = `${l.kind}:${l.source_key}`, set = links.get(key) ?? new Set(); set.add(group); links.set(key, set); }
  }
  const episodeWorkflows=new Map<string,ReturnType<typeof workflowReference>>(), episodeLoops=new Map<string,string>();
  const episodeRefs = new Map<string, Set<string>>(), mirrored = new Set<string>();
  const completeEpisodes = new Set((db.prepare(`SELECT o.task_id,o.episode_id FROM agent_loop_outcomes o
    WHERE o.completion_event_id IS NOT NULL
      AND EXISTS (SELECT 1 FROM agent_loop_runs r WHERE r.task_id=o.task_id AND r.episode_id=o.episode_id)
      AND NOT EXISTS (SELECT 1 FROM agent_loop_runs r WHERE r.task_id=o.task_id AND r.episode_id=o.episode_id AND r.completed_event_id IS NULL)`)
    .all() as { task_id: string; episode_id: string }[]).map(r => JSON.stringify([r.task_id, r.episode_id])));
  for (const r of db.prepare("SELECT task_id,episode_id,payload_json,attributes_json,loop_name,loop_version FROM agent_loop_tasks").all() as { task_id: string; episode_id: string; payload_json: string; attributes_json: string;loop_name:string;loop_version:string }[]) {
    const key = JSON.stringify([r.task_id, r.episode_id]);
    const p = object(JSON.parse(r.payload_json)), attrs = object(JSON.parse(r.attributes_json));
    const set = new Set(links.get(`episode:${key}`) ?? []);
    for (const v of [p.github, attrs.github]) {
      const gh = githubReferenceSchema.safeParse(v);
      if (gh.success) { const group = prToGroup.get(deliveryId(gh.data.repository_id, gh.data.pull_request)); if (group) set.add(group); }
    }
    episodeRefs.set(key, set);episodeWorkflows.set(key,workflowReference(p.workflow??attrs.workflow));episodeLoops.set(key,`${r.loop_name??'unknown'} @ ${r.loop_version??'unknown'}`);
    // Explicit whole-session replacement prevents double counting native and generic exports.
    if (!nativePreferred.has(key) && completeEpisodes.has(key) && Array.isArray(p.replaces_local_sessions)) for (const s of p.replaces_local_sessions) {
      const session = object(s);
      if (typeof session.source === "string" && typeof session.session_id === "string") mirrored.add(JSON.stringify([session.source, session.session_id]));
    }
  }
  const result: CostRecord[] = [];
  const runs = db.prepare(`SELECT r.*, t.producer_name, o.attributes_json, s.payload_json AS start_payload_json, s.attributes_json AS start_attributes_json FROM agent_loop_runs r
    LEFT JOIN agent_loop_tasks t ON t.task_id=r.task_id AND t.episode_id=r.episode_id
    LEFT JOIN agent_loop_observations o ON o.event_id=COALESCE(r.completed_event_id,r.started_event_id)
    LEFT JOIN agent_loop_observations s ON s.event_id=r.started_event_id`).all() as (ObjectValue & { payload_json: string; attributes_json: string | null; start_payload_json: string | null; start_attributes_json: string | null })[];
  for (const r of runs) {
    if(nativePreferred.has(JSON.stringify([r.task_id,r.episode_id])))continue;
    const p = object(JSON.parse(r.payload_json)), attrs = object(JSON.parse(r.attributes_json ?? "{}"));
    const targets = new Set(episodeRefs.get(JSON.stringify([r.task_id, r.episode_id])) ?? []);
    const start = object(JSON.parse(r.start_payload_json ?? "{}")), startAttrs = object(JSON.parse(r.start_attributes_json ?? "{}"));
    for (const v of [p.github, attrs.github, start.github, startAttrs.github]) {
      const gh = githubReferenceSchema.safeParse(v);
      if (gh.success) { const group = prToGroup.get(deliveryId(gh.data.repository_id, gh.data.pull_request)); if (group) targets.add(group); }
    }
    const costs = object(p.costs), usage=object(p.usage), usd = costs.currency === undefined || costs.currency === "USD";
    // This producer's projection returns an all-zero packet when its meter
    // query fails or has no snapshots. That packet cannot establish free work.
    // Independent producers may still explicitly report a legitimate zero cost.
    const unmetered=r.producer_name==='skeleton-crew'&&usage.total_tokens===0&&
      ['input_tokens','output_tokens','cache_read_tokens','cache_write_tokens','reasoning_tokens'].every(k=>usage[k]===0)&&
      ['charged_usd','marginal_usd','api_equivalent_usd'].every(k=>costs[k]===0);
    result.push({ id: `run:${r.run_id}`, groups: [...targets], day: typeof (r.completed_at??r.started_at)==='string'?String(r.completed_at??r.started_at).slice(0,10):null, arm: armIdentity(r), billing_mode: billingMode(r.billing_mode ?? object(p.arm).billing_mode ?? object(start.arm).billing_mode), workflow: workflowReference(p.workflow ?? start.workflow)??episodeWorkflows.get(JSON.stringify([r.task_id,r.episode_id])), observed_loop:episodeLoops.get(JSON.stringify([r.task_id,r.episode_id])), count: 1,
      charged_usd: usd&&!unmetered ? money(costs.charged_usd) : null, marginal_usd: usd&&!unmetered ? money(costs.marginal_usd) : null,
      api_equivalent_usd: usd&&!unmetered ? money(costs.api_equivalent_usd) : null });
  }
  const contextURLs=new Map<string,Set<string>>();
  for(const row of db.prepare("SELECT payload_json FROM delivery_events WHERE kind='session-context'").all() as {payload_json:string}[]){const p=JSON.parse(row.payload_json) as {source_key:string;urls:string[]};const urls=contextURLs.get(p.source_key)??new Set<string>();for(const u of p.urls)urls.add(u);contextURLs.set(p.source_key,urls);}
  const contextSessions=new Set(contextURLs.keys());
  const rates = allModelRates(db);
  const nativeWorkflows=new Map<string,{workflow?:{id:string;version:string;configuration_hash:string};observed_loop:string}>();
  if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='team_session_workflows'").get())for(const row of db.prepare('SELECT source_key,workflow_json FROM team_session_workflows').all() as {source_key:string;workflow_json:string}[])nativeWorkflows.set(row.source_key,JSON.parse(row.workflow_json));
  const linkedSessions = [...new Set([...mirrored, ...nativeWorkflows.keys(), ...[...links.keys()].filter(k => k.startsWith("session:")).map(k => k.slice(8))])];
  // Unlinked native sessions need only model/day totals. Avoid sorting the entire
  // historical ledger into session-level rows when no PR can use that detail.
  const boundSession = linkedSessions.length ? "CASE WHEN json_array(source,session_id) IN (SELECT value FROM json_each(?)) THEN session_id ELSE NULL END" : "NULL";
  // Aggregate millions of native token events in SQLite, with daily dated-rate boundaries.
  const native = db.prepare(`SELECT source,${boundSession} AS bound_session,model,agent,requested_effort,work_ref AS bound_work_ref,event_links.event_deliveries,substr(ts,1,10) AS day,
    COUNT(*) AS n, COUNT(cost_usd_reported) AS priced, SUM(cost_usd_reported) AS charged,
    SUM(input_tokens) AS input_tokens,SUM(output_tokens) AS output_tokens,SUM(reasoning_tokens) AS reasoning_tokens,
    SUM(cache_read_tokens) AS cache_read_tokens,SUM(cache_write_tokens) AS cache_write_tokens,
    SUM(cache_write_1h_tokens) AS cache_write_1h_tokens
    FROM usage_events LEFT JOIN (
      SELECT source_key,json_group_array(delivery_id) AS event_deliveries FROM delivery_links WHERE kind='usage-event' GROUP BY source_key
    ) event_links ON event_links.source_key=usage_events.dedup_key
    GROUP BY source,bound_session,model,agent,requested_effort,work_ref,event_links.event_deliveries,substr(ts,1,10)`)
    .all(...(linkedSessions.length ? [JSON.stringify(linkedSessions)] : [])) as ObjectValue[];
  for (const r of native) {
    const session = JSON.stringify([r.source, r.bound_session]);
    if (mirrored.has(session)) continue;
    const eventTargets=typeof r.event_deliveries==='string'?(JSON.parse(r.event_deliveries) as string[]).map(id=>prToGroup.get(id)).filter((id):id is string=>!!id):null;
    const targets = eventTargets?new Set(eventTargets):new Set([...(contextSessions.has(session)?[]:links.get(`session:${session}`)??[]), ...(refs.get(String(r.bound_work_ref)) ?? [])]);
    // Exact dated rates only: a missing rate is unknown, not a borrowed model's zero/floor.
    const rate = rates.get(String(r.model))?.find(rate => (rate.effective_date ?? "1970-01-01") <= String(r.day));
    const tokens = Object.fromEntries(["input_tokens", "output_tokens", "reasoning_tokens", "cache_read_tokens", "cache_write_tokens", "cache_write_1h_tokens"].map(k => [k, Number(r[k] ?? 0)]));
    result.push({ ...nativeWorkflows.get(session), id: `native:${hash([session, r.model, r.agent, r.requested_effort, r.bound_work_ref, r.event_deliveries, r.day])}`, groups: [...targets], day:typeof r.day==='string'?r.day:null,
      arm: armIdentity({ model: r.model, runtime: r.agent ?? r.source, effort: r.requested_effort }), count: Number(r.n),
      charged_usd: r.priced === r.n ? money(r.charged) : null, marginal_usd: null,
      api_equivalent_usd: rate ? costFromRates(rate, tokens) : null,
      known: { charged_usd: Number(r.charged ?? 0) }, missing: { charged_usd: Number(r.n) - Number(r.priced) } });
  }
  return result;
}

export type DeliveryTier = "open" | "pending" | "unverified" | "verified-clean" | "assisted-prompt" | "assisted-code" | "failed";
export interface VerificationState { tier: DeliveryTier; reasons: string[]; human_minutes: number | null; evidence: Verification[] }
export function verifyDelivery(pr: PullRequestSnapshot, evidence: Verification[], cfg: DeliveryConfig, now = Date.now()): VerificationState {
  const sorted = [...evidence].sort((a, b) => a.occurred_at.localeCompare(b.occurred_at) || a.event_id.localeCompare(b.event_id));
  const current: Partial<Verification> = {};
  let level: number | null = null, minutes: number | null = null;
  let regressed = pr.regression_refs.length > 0;
  for (const e of sorted) {
    if (Date.parse(e.occurred_at) > now) continue;
    if (e.intervention_level != null) level = Math.max(level ?? 0, e.intervention_level);
    if (e.human_minutes !== undefined) minutes = e.human_minutes;
    if (e.regression_detected) regressed = true;
    if (e.revision === pr.head_sha || (pr.merge_sha && e.revision === pr.merge_sha)) Object.assign(current, e);
  }
  const state = (tier: DeliveryTier, reasons: string[]): VerificationState => ({ tier, reasons, human_minutes: minutes, evidence: sorted });
  if (pr.state === "open") return state("open", ["PR is open"]);
  if (!pr.merged_at) return state("failed", ["Closed without merging"]);
  if (pr.base_branch !== pr.delivery_branch) return state("unverified", ["Merged into a different delivery branch"]);
  if (regressed || level === 3) return state("failed", [regressed ? "Linked revert or regression" : "Abandoned delivery"]);
  if ([current.ci, current.regression, current.test_integrity].includes("fail")) return state("failed", ["A trusted verification gate failed"]);
  const reasons: string[] = [];
  for (const key of ["ci", "regression", "test_integrity"] as const) if (current[key] !== "pass") reasons.push(`${key}: missing trusted passing evidence for delivered revision`);
  if (level === null) reasons.push("Corrective human intervention is unknown");
  const settledAt = Date.parse(pr.merged_at) + cfg.survival_days * 86400000;
  if (now < settledAt) return state("pending", [...reasons, "Survival window is pending"]);
  const observed = Math.max(survivalObservedThrough(pr), Date.parse(current.survival_observed_through ?? "") || 0);
  if (observed < settledAt) reasons.push("Survival observation is incomplete");
  if (reasons.length) return state("unverified", reasons);
  return state(level === 2 ? "assisted-code" : level === 1 ? "assisted-prompt" : "verified-clean", []);
}

export interface DeliveryView {
  id: string; members: PullRequestSnapshot[]; tier: DeliveryTier; reasons: string[];
  assessment: Assessment | null; assessment_record: AssessmentRow | null; assessment_history: AssessmentRow[];
  costs: Record<CostBasis, CostTotal>; execution: { arm: string; label: string; billing_modes: BillingMode[]; costs: Record<CostBasis, CostTotal> }[];
  workflow: string; workflow_label: string; workflow_complete: boolean; workflow_identity?: {id:string;version:string;configuration_hash:string}; workflow_signature?: string; mixed: boolean; human_cost_usd: number | null;
  assessor_cost_usd: number | null; assessor_known_usd: number; evidence: Verification[];
}
const BASES: CostBasis[] = ["charged_usd", "marginal_usd", "api_equivalent_usd"];
function costsFor(rows: CostRecord[]): Record<CostBasis, CostTotal> { return Object.fromEntries(BASES.map(b => [b, totalCost(rows, b)])) as Record<CostBasis, CostTotal>; }
export interface Comparison {
  cohort: string; repo: string; task_type: string; scope: string; band: string; workflow: string; label: string;
  attempts: number; verified_clean: number; assisted: number; unknown: number; clean_rate: number | null;
  clean_rate_interval: [number, number] | null; cost: CostTotal; verified_hours: number; assisted_hours: number;
  cost_per_clean: number | null; cost_per_expert_hour: number | null; sizing_range: [number, number] | null;
  human_cost_usd: number | null; combined_per_expert_hour: number | null;
}
export function comparisons(deliveries: DeliveryView[], basis: CostBasis): Comparison[] {
  const buckets = new Map<string, DeliveryView[]>();
  for (const d of deliveries) {
    if (!d.assessment || !d.execution.length || d.execution.some(e => JSON.parse(e.arm)[1] === "unknown") || d.tier === "open" || d.tier === "pending") continue;
    const a = d.assessment;
    const key = JSON.stringify([[...new Set(d.members.map(p => p.repo))].sort().join(" + "), a.task_type, a.scope, effortBand(a.expert_hours.central), d.assessment_record!.configuration, d.workflow]);
    buckets.set(key, [...(buckets.get(key) ?? []), d]);
  }
  return [...buckets.entries()].map(([key, ds]) => {
    const [repo, type, scope, band] = JSON.parse(key), first = ds[0];
    const clean = ds.filter(d => d.tier === "verified-clean"), assisted = ds.filter(d => d.tier.startsWith("assisted"));
    const unknown = ds.filter(d => d.tier === "unverified").length, n = ds.length - unknown;
    const total = ds.reduce((s, d) => s + d.costs[basis].known_usd, 0), missing = ds.reduce((s, d) => s + d.costs[basis].missing_records, 0);
    const complete = ds.every(d => d.costs[basis].total_usd !== null), cost = complete ? total : null;
    const hours = clean.reduce((s, d) => s + d.assessment!.expert_hours.central, 0);
    const low = clean.reduce((s, d) => s + d.assessment!.expert_hours.low, 0), high = clean.reduce((s, d) => s + d.assessment!.expert_hours.high, 0);
    const human = ds.every(d => d.human_cost_usd !== null) ? ds.reduce((s, d) => s + d.human_cost_usd!, 0) : null;
    return { cohort: key, repo, task_type: type, scope, band, workflow: first.workflow, label: first.workflow_label,
      attempts: ds.length, verified_clean: clean.length, assisted: assisted.length, unknown, clean_rate: n ? clean.length / n : null,
      clean_rate_interval: wilsonInterval(clean.length, n), cost: { known_usd: total, missing_records: missing, records: ds.reduce((s, d) => s + d.costs[basis].records, 0), total_usd: cost },
      verified_hours: hours, assisted_hours: assisted.reduce((s, d) => s + d.assessment!.expert_hours.central, 0),
      cost_per_clean: cost !== null && clean.length ? cost / clean.length : null,
      cost_per_expert_hour: cost !== null && hours ? cost / hours : null,
      sizing_range: cost !== null && low && high ? [cost / high, cost / low] as [number, number] : null,
      human_cost_usd: human, combined_per_expert_hour: cost !== null && human !== null && hours ? (cost + human) / hours : null };
  });
}

export function deliveryDashboard(opts: { storePath?: string; cfg?: DeliveryConfig; basis?: CostBasis; repo?: string; configuration?: string; now?: number } = {}) {
  const cfg = opts.cfg ?? deliveryConfig(), basis = opts.basis ?? "charged_usd", configuration = opts.configuration ?? assessorConfiguration(cfg);
  return withStore(db => {
    const groups = groupMembers(db), records = costRecords(db, groups);
    const assessments = db.prepare("SELECT * FROM delivery_assessments ORDER BY created_at,rowid").all() as AssessmentRow[];
    const evidence = (db.prepare("SELECT payload_json FROM delivery_evidence ORDER BY occurred_at,id").all() as { payload_json: string }[]).map(r => JSON.parse(r.payload_json) as Verification);
    const costsByGroup=new Map<string,CostRecord[]>();
    for(const record of records)if(record.groups.length===1){const id=record.groups[0];const rows=costsByGroup.get(id)??[];rows.push(record);costsByGroup.set(id,rows);}
    const assessmentByGroup=new Map<string,AssessmentRow[]>();
    for(const row of assessments){const history=assessmentByGroup.get(row.group_id)??[];history.push(row);assessmentByGroup.set(row.group_id,history);}
    const views: DeliveryView[] = [];
    const definitions = (cfg.workflows??[]).map(w=>({...w,configuration_hash:workflowHash(w.configuration)}));
    const importedDefinitions=(db.prepare("SELECT payload_json FROM delivery_events WHERE kind='workflow-definition'").all() as {payload_json:string}[]).map(r=>JSON.parse(r.payload_json) as {id:string;name:string;version:string;configuration_hash:string});
    const knownDefinitions=[...definitions,...importedDefinitions];
    for (const [id, members] of groups) {
      if (opts.repo && !members.some(p => p.repo === opts.repo)) continue;
      const rows = costsByGroup.get(id)??[];
      const history = assessmentByGroup.get(id)??[];
      const assessmentRow = history.filter(a => a.configuration === configuration && a.input_hash === assessmentHash(members)).at(-1) ?? null;
      const parsed = assessmentRow?.status === "complete" ? assessmentSchema.safeParse(JSON.parse(assessmentRow.result_json)) : null;
      const states = members.map(p => verifyDelivery(p, evidence.filter(e => e.delivery_id === p.id), cfg, opts.now));
      const priority: DeliveryTier[] = ["open", "failed", "pending", "unverified", "assisted-code", "assisted-prompt", "verified-clean"];
      const tier = priority.find(t => states.some(s => s.tier === t))!;
      const arms = [...new Set(rows.map(r => r.arm))].sort();
      const declared=rows.map(r=>r.workflow).filter(Boolean);
      const refs=[...new Set(declared.map(w=>JSON.stringify(w)))];
      const definition=refs.length===1&&declared.length===rows.length?knownDefinitions.find(w=>JSON.stringify({id:w.id,version:w.version,configuration_hash:w.configuration_hash})===refs[0]):undefined;
      const observedLabel=arms.length?`Incomplete · ${[...new Set(rows.map(r=>r.observed_loop).filter(Boolean))].join(" + ")} ${arms.map(armLabel).join(" + ")} · ${hash([arms,refs]).slice(0,8)}`:'Unattributed';
      views.push({ id, members, tier, reasons: [...new Set(states.flatMap(s => s.reasons))], assessment: parsed?.success ? parsed.data : null,
        assessment_record: assessmentRow, assessment_history: history, costs: costsFor(rows),
        execution: arms.map(arm => ({ arm, label: armLabel(arm), billing_modes: [...new Set(rows.filter(r => r.arm === arm).map(r => r.billing_mode ?? "unknown"))], costs: costsFor(rows.filter(r => r.arm === arm)) })),
        workflow: JSON.stringify(arms), workflow_label: definition ? `${definition.name} @ ${definition.version} · ${definition.configuration_hash.slice(0,8)}` : observedLabel, workflow_complete: !!definition,
        workflow_identity: definition ? {id:definition.id,version:definition.version,configuration_hash:definition.configuration_hash} : undefined,
        workflow_signature: hash([arms,refs.sort(),[...new Set(rows.map(r=>r.observed_loop).filter(Boolean))].sort()]),
        mixed: arms.length > 1, human_cost_usd: cfg.hourly_rate_usd !== null && states.every(s => s.human_minutes !== null) ? states.reduce((sum, s) => sum + s.human_minutes!, 0) / 60 * cfg.hourly_rate_usd : null,
        assessor_cost_usd: history.every(a => a.cost_usd !== null) ? history.reduce((sum, a) => sum + a.cost_usd!, 0) : null,
        assessor_known_usd: history.reduce((sum, a) => sum + (a.cost_usd ?? 0), 0), evidence: states.flatMap(s => s.evidence) });
    }
    const unallocated = records.filter(r => r.groups.length !== 1);
    return { schema_version: "1.0", configuration, configurations: [...new Set(assessments.map(a => a.configuration))], basis,
      deliveries: views, comparisons: comparisons(views, basis),
      spend: (()=>{const days=new Map<string,CostRecord[]>();for(const r of records){const a=JSON.parse(r.arm),model=JSON.stringify([a[0],a[1],a[3]]),key=JSON.stringify([r.day??null,model]);const rows=days.get(key)??[];rows.push(r);days.set(key,rows);}return [...days].map(([key,rs])=>{const [day,model]=JSON.parse(key);return {day,model,costs:costsFor(rs)};});})(),
      coverage: { total_work_items: views.length, assessed: views.filter(d => d.assessment).length, verified_clean: views.filter(d => d.tier === "verified-clean").length,
        unallocated: costsFor(unallocated), unattributed_work_items: views.filter(d => !d.execution.length).length,
        pending: views.filter(d => d.tier === "pending" || d.tier === "open").length,
        allocation_scope: "all imported usage; unallocated spend is excluded from cohort rates" },
      health: { github: cfg.repos.map(repo => ({ repo, last_sync: getOffset(db, "delivery-github", repo), error: getOffset(db, "delivery-github-error", repo) })),
        worker: getOffset(db, "delivery-worker", "heartbeat"),
        worker_stale: (opts.now ?? Date.now()) - Date.parse(getOffset(db, "delivery-worker", "heartbeat") ?? "1970-01-01") > 120000,
        jobs: db.prepare("SELECT state,COUNT(*) AS count FROM delivery_jobs GROUP BY state").all() as { state: string; count: number }[],
        failures: db.prepare("SELECT id,kind,error FROM delivery_jobs WHERE state='failed' ORDER BY updated_at DESC LIMIT 10").all() as { id: string; kind: string; error: string }[] } };
  }, opts.storePath);
}
