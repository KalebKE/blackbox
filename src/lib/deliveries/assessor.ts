import crypto from "node:crypto";
import { ASSESSOR_SYSTEM_PROMPT } from "./rubric";
import { assessFixed, guideBundleHash, fixedRubricHash } from "./fixed-assessor";
import { withStore } from "../store";
import { deliveryConfig, assessorExecution, type DeliveryConfig } from "./config";
import { GitHubClient, type Fetcher } from "./github";
import { enqueue, membersOf, hash } from "./ledger";
import { assessmentSchema, RUBRIC_VERSION, type Assessment, type PullRequestSnapshot } from "./types";
import { providerCompletion, providerRequest, type Completion, type Message } from "./providers";

export { ASSESSOR_SYSTEM_PROMPT } from "./rubric";


export function assessmentInput(members: PullRequestSnapshot[]): unknown[] {
  return [...members].sort((a, b) => a.id.localeCompare(b.id)).map(p => ({
    id: p.id, repo: p.repo, number: p.number, title: p.title, body: p.body,
    base_sha: p.base_sha, head_sha: p.head_sha, linked_issues: p.linked_issues,
    files: p.files, supporting_files:p.supporting_files, context_complete: p.context_complete !== false,
  }));
}
export function assessmentHash(members: PullRequestSnapshot[]): string { return hash(assessmentInput(members)); }
export function assessorConfiguration(cfg: DeliveryConfig): string {
  const a = cfg.assessor;
  return `${a.rubric_mode === "project-guide-v1" ? "project-guide-v1" : RUBRIC_VERSION}:${a.provider}:${a.model ?? "unconfigured"}:${hash({ url: a.url, model: a.model, provider: a.provider, version: a.provider === "anthropic" ? a.anthropic_version : undefined, rubric: a.rubric_mode, rubric_fingerprint: a.rubric_mode === "project-guide-v1" ? fixedRubricHash() : undefined, guides: a.rubric_mode === "project-guide-v1" ? guideBundleHash(a.guide_bundle) : undefined, temperature: a.temperature, reasoning: a.reasoning_effort, turns: a.max_turns, output: a.max_output_tokens, context: a.max_context_chars }).slice(0, 16)}`;
}
export interface AssessmentRow {
  id: string; group_id: string; input_hash: string; configuration: string; created_at: string;
  status: "complete" | "incomplete"; result_json: string; cost_usd: number | null; usage_json: string; error: string | null;
}
export function queueAssessment(groupId: string, opts: { cfg?: DeliveryConfig; force?: boolean; storePath?: string } = {}): boolean {
  const cfg = opts.cfg ?? deliveryConfig();
  if (!cfg.assessor.url || !cfg.assessor.model) throw new Error("configure deliveries.assessor.url and model first");
  return withStore(db => {
    const members = membersOf(db,groupId);
    if (!members) throw new Error("unknown work item");
    if (members.some(p => p.state !== "closed")) throw new Error("all PRs must be closed before final assessment");
    const key = `assess:${hash([groupId, assessmentHash(members), assessorConfiguration(cfg)])}`;
    return enqueue(db, opts.force ? `${key}:${crypto.randomUUID()}` : key, "assess", { group_id: groupId, force: opts.force ?? false });
  }, opts.storePath);
}

const TOOLS = [
  { type: "function", function: { name: "read_file", description: "Read a repository file at the pinned base or head revision.", parameters: { type: "object", properties: { member: { type: "integer" }, revision: { type: "string", enum: ["base", "head"] }, path: { type: "string" } }, required: ["member", "revision", "path"], additionalProperties: false } } },
  { type: "function", function: { name: "list_files", description: "Find repository paths containing a substring at a pinned revision.", parameters: { type: "object", properties: { member: { type: "integer" }, revision: { type: "string", enum: ["base", "head"] }, query: { type: "string" } }, required: ["member", "revision", "query"], additionalProperties: false } } },
  { type: "function", function: { name: "read_diff", description: "Read the available PR patch for a file. If unavailable, read base and head files.", parameters: { type: "object", properties: { member: { type: "integer" }, path: { type: "string" } }, required: ["member", "path"], additionalProperties: false } } },
];

export async function assessGroup(groupId: string, opts: { cfg?: DeliveryConfig; client?: GitHubClient; fetcher?: Fetcher; storePath?: string; backfillRunId?: string; backfillJobId?: string } = {}): Promise<AssessmentRow> {
  const cfg = opts.cfg ?? deliveryConfig(), a = assessorExecution(cfg.assessor);
  if (!a.url || !a.model) throw new Error("assessor endpoint and model are required");
  const members = withStore(db => membersOf(db,groupId), opts.storePath);
  if (!members || members.some(p => p.state !== "closed")) throw new Error("work item is missing or not closed");
  const configuration = assessorConfiguration(cfg), inputHash = assessmentHash(members);

  if (a.rubric_mode === "project-guide-v1") {
    const result = await assessFixed(members, cfg, opts.fetcher ?? fetch);
    if(opts.backfillRunId)result.usage.backfill_run_id=opts.backfillRunId;
    if(opts.backfillJobId)result.usage.backfill_job_id=opts.backfillJobId;
    const row: AssessmentRow = { id: crypto.randomUUID(), group_id: groupId, input_hash: inputHash, configuration,
      created_at: new Date().toISOString(), status: result.assessment && !result.error ? "complete" : "incomplete",
      result_json: JSON.stringify(result.assessment), cost_usd: result.cost, usage_json: JSON.stringify(result.usage), error: result.error };
    withStore(db => db.prepare("INSERT INTO delivery_assessments VALUES (?,?,?,?,?,?,?,?,?,?)").run(row.id,row.group_id,row.input_hash,row.configuration,row.created_at,row.status,row.result_json,row.cost_usd,row.usage_json,row.error), opts.storePath);
    return row;
  }
  const fetcher = opts.fetcher ?? fetch, github = opts.client ?? new GitHubClient(cfg.github_token, fetcher, cfg.github_accounts);
  const usage = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, complete: true, requests: 0, valuation: "estimated_api", cache_pricing: "standard input rate; excludes cache discounts/premiums", assessor_provider: a.provider, assessor_model: a.model, rubric: RUBRIC_VERSION, retrospective: true };
  let assessment: Assessment | null = null, error: string | null = null;
  const deadline = Date.now() + a.timeout_seconds * 1000;
  // Metadata includes every path; large patches are retrieved explicitly instead of silently clipped.
  const initial = members.map((p, member) => ({
    member, repo: p.repo, number: p.number, title: p.title, body: p.body,
    base_sha: p.base_sha, head_sha: p.head_sha, linked_issues: p.linked_issues,
    files: p.files.map(f => ({ path: f.filename, status: f.status, additions: f.additions, deletions: f.deletions })),
  }));
  const messages: Message[] = [{ role: "system", content: ASSESSOR_SYSTEM_PROMPT }, { role: "user", content: JSON.stringify(initial) }];
  const inspected = new Set<number>();
  try {
    if (members.some(p => p.context_complete === false)) throw new Error("GitHub context is incomplete; synchronize missing evidence before assessment");
    for (let turn = 0; turn < a.max_turns; turn++) {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error("assessment time budget exhausted");
      if (JSON.stringify(messages).length > a.max_context_chars) throw new Error("assessment context budget exhausted; relevant context is incomplete");
      usage.requests++;
      let response: Response;
      try {
        const request = providerRequest(a, messages, TOOLS);
        response = await fetcher(a.url, { method: "POST", redirect: "error", signal: AbortSignal.timeout(left),
          headers: request.headers, body: JSON.stringify(request.body),
        });
      } catch (e) { usage.complete = false; throw e; }
      if (!response.ok) { usage.complete = false; throw new Error(`assessor HTTP ${response.status}`); }
      let data: Completion;
      try { data = providerCompletion(a, await response.json()); }
      catch (e) { usage.complete = false; throw e; }
      if (typeof data.usage?.prompt_tokens !== "number" || typeof data.usage?.completion_tokens !== "number") usage.complete = false;
      usage.input_tokens += data.usage?.prompt_tokens ?? 0;
      usage.output_tokens += data.usage?.completion_tokens ?? 0;
      usage.cache_read_tokens += data.usage?.cache_read_tokens ?? 0;
      usage.cache_write_tokens += data.usage?.cache_write_tokens ?? 0;
      const message = data.choices?.[0]?.message;
      if (!message) throw new Error("assessor returned no message");
      if (!message.tool_calls?.length) {
        assessment = assessmentSchema.parse(JSON.parse(message.content ?? ""));
        if (inspected.size !== members.length) error = "assessor did not inspect code or diffs for every PR";
        if (assessment.missing_information.length) error = "assessor reported missing information";
        break;
      }
      if (message.tool_calls.length > 8) throw new Error("too many tool calls in one assessment turn");
      messages.push({ role: "assistant", content: message.content ?? null, tool_calls: message.tool_calls,
        ...(message.native_content ? { native_content: message.native_content } : {}),
        ...(message.reasoning_details ? { reasoning_details: message.reasoning_details } : {}),
        ...(message.reasoning_content ? { reasoning_content: message.reasoning_content } : {}) });
      for (const call of message.tool_calls) {
        if (Date.now() >= deadline) throw new Error("assessment time budget exhausted");
        let result: unknown;
        try {
          const args = JSON.parse(call.function.arguments) as { member: number; revision?: string; path?: string; query?: string };
          if (!Number.isInteger(args.member) || !members[args.member]) throw new Error("invalid member");
          const p = members[args.member];
          if (call.function.name === "read_diff") {
            const f = p.files.find(f => f.filename === args.path);
            result = f?.patch ? { path: f.filename, patch: f.patch } : { unavailable: "patch unavailable; inspect base and head files" };
            if (f?.patch) inspected.add(args.member);
          } else {
            if (args.revision !== "base" && args.revision !== "head") throw new Error("revision must be base or head");
            const sha = args.revision === "base" ? p.base_sha : p.head_sha;
            if (call.function.name === "read_file" && typeof args.path === "string") {
              result = await github.readFile(p.repo, sha, args.path);
              if (result && typeof result === "object" && "content" in result) inspected.add(args.member);
            }
            else if (call.function.name === "list_files" && typeof args.query === "string") result = await github.listFiles(p.repo, sha, args.query);
            else throw new Error("unsupported read-only tool");
          }
        } catch { result = { unavailable: "tool failed or request was invalid; account for missing context" }; }
        messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
      }
    }
    if (!assessment) error = "assessment turn budget exhausted";
  } catch (e) {
    // Do not persist raw HTTP bodies, credentials, or model output on errors.
    error = e instanceof SyntaxError ? "invalid assessor JSON" : e instanceof Error && e.name === "ZodError" ? "invalid assessment schema" : e instanceof Error ? e.message.slice(0, 300) : "assessment failed";
  }
  const cost = usage.complete && a.input_per_million !== undefined && a.output_per_million !== undefined
    ? (usage.input_tokens * a.input_per_million + usage.output_tokens * a.output_per_million) / 1e6 : null;
  const row: AssessmentRow = { id: crypto.randomUUID(), group_id: groupId, input_hash: inputHash, configuration,
    created_at: new Date().toISOString(), status: assessment && !error ? "complete" : "incomplete",
    result_json: JSON.stringify(assessment), cost_usd: cost, usage_json: JSON.stringify(usage), error };
  withStore(db => db.prepare("INSERT INTO delivery_assessments VALUES (?,?,?,?,?,?,?,?,?,?)")
    .run(row.id, row.group_id, row.input_hash, row.configuration, row.created_at, row.status, row.result_json, row.cost_usd, row.usage_json, row.error), opts.storePath);
  return row;
}

export function correctAssessment(parentId: string, raw: unknown, reason: string, storePath?: string): string {
  const result = assessmentSchema.parse(raw);
  if (!reason.trim()) throw new Error("a correction reason is required");
  return withStore(db => {
    const parent = db.prepare("SELECT * FROM delivery_assessments WHERE id=?").get(parentId) as AssessmentRow | undefined;
    if (!parent) throw new Error("unknown assessment");
    const id = crypto.randomUUID();
    db.prepare("INSERT INTO delivery_assessments VALUES (?,?,?,?,?,?,?,?,?,?)").run(id, parent.group_id, parent.input_hash, parent.configuration,
      new Date().toISOString(), result.missing_information.length ? "incomplete" : "complete", JSON.stringify(result), 0,
      JSON.stringify({ source: "human-correction", supersedes: parentId, reason }), result.missing_information.length ? "missing information" : null);
    return id;
  }, storePath);
}
