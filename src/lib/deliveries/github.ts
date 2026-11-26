import { teamMode } from "../team/config";
import { repositoryToken } from "../team/github-app";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { z } from "zod";
import { getOffset, putOffset, withStore } from "../store";
import { deliveryConfig, type DeliveryConfig } from "./config";
import { receiveWebhook, saveSnapshot, snapshots } from "./ledger";
import { deliveryId, type PullRequestSnapshot } from "./types";

export type Fetcher = typeof fetch;
const prSchema = z.object({
  number: z.number().int(), html_url: z.string().url(), title: z.string(), body: z.string().nullable(),
  state: z.enum(["open", "closed"]), created_at: z.string().datetime({ offset: true }),
  updated_at: z.string().datetime({ offset: true }), closed_at: z.string().nullable(),
  merged_at: z.string().nullable(), merge_commit_sha: z.string().nullable(),
  base: z.object({ sha: z.string(), ref: z.string() }), head: z.object({ sha: z.string() }),
});
const repoSchema = z.object({ id: z.union([z.number(), z.string()]), full_name: z.string(), default_branch: z.string() });

/** Only GitHub REST paths on api.github.com; never follows URLs from PR text. */
export class GitHubClient {
  private accountTokens = new Map<string, string>();
  constructor(private token: string | undefined, private fetcher: Fetcher = fetch, private accounts: Record<string, string> = {}) {}
  async get<T>(path: string): Promise<T> {
    if (!path.startsWith("/repos/")) throw new Error("unsupported GitHub resource");
    const repo = path.match(/^\/repos\/([^/]+\/[^/?]+)/)?.[1];
    const account = repo && this.accounts[repo];
    let teamToken: string | undefined;
    if (teamMode()) teamToken = await repositoryToken(path);
    else if (account) {
      if (!this.accountTokens.has(account)) {
        try {
          const token = execFileSync("gh", ["auth", "token", "--hostname", "github.com", "--user", account], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10000 }).trim();
          if (!token) throw new Error("empty token");
          this.accountTokens.set(account, token);
        } catch { throw new Error(`GitHub credential unavailable for configured account ${account}`); }
      }
      teamToken = this.accountTokens.get(account);
    } else teamToken = this.token;
    const response = await this.fetcher(`https://api.github.com${path}`, {
      headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28",
        ...(teamToken ? { Authorization: `Bearer ${teamToken}` } : {}) },
      signal: AbortSignal.timeout(30000), redirect: "error",
    });
    if (!response.ok) throw new Error(`GitHub HTTP ${response.status}${response.status === 403 || response.status === 429 ? " (check permissions or rate limit)" : ""}`);
    return response.json() as Promise<T>;
  }
  async pages<T>(path: string, field?: string): Promise<T[]> {
    const result: T[] = [];
    for (let page = 1; page <= 100; page++) {
      const body = await this.get<unknown>(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
      const rows = field ? (body as Record<string, unknown>)[field] : body;
      if (!Array.isArray(rows)) throw new Error("invalid GitHub page");
      result.push(...rows as T[]);
      if (rows.length < 100) return result;
    }
    throw new Error("GitHub pagination limit reached; data is incomplete");
  }
  async snapshot(repo: string, number: number, cfg: DeliveryConfig): Promise<PullRequestSnapshot> {
    const root = `/repos/${repo}`;
    const [repoRaw, prRaw] = await Promise.all([this.get(root), this.get(`${root}/pulls/${number}`)]);
    const r = repoSchema.parse(repoRaw), p = prSchema.parse(prRaw);
    const syncErrors: string[] = [];
    let contextComplete = true;
    async function optional<T>(label: string, read: Promise<T>, fallback: T, context = false): Promise<T> {
      try { return await read; }
      catch (e) {
        syncErrors.push(`${label}: ${e instanceof Error ? e.message : "unavailable"}`);
        if (context) contextComplete = false;
        return fallback;
      }
    }
    const [files, commits, checks] = await Promise.all([
      optional("files", this.pages<PullRequestSnapshot["files"][number]>(`${root}/pulls/${number}/files`), [], true),
      optional("commits", this.pages<{ sha: string }>(`${root}/pulls/${number}/commits`), [], true),
      optional("checks", this.pages<{ name: string; app?: { id: number }; head_sha: string; conclusion: string | null; html_url: string }>(`${root}/commits/${p.head.sha}/check-runs`, "check_runs"), []),
    ]);
    // GitHub caps PR files at 3000 and commits at 250. Do not claim complete context at either cap.
    if (files.length >= 3000 || commits.length >= 250) {
      contextComplete = false;
      syncErrors.push("PR exceeds GitHub's files/commits completeness limit");
    }
    const issues: PullRequestSnapshot["linked_issues"] = [];
    const issueNumbers = new Set([...((p.body ?? "").matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)/gi))].map(m => Number(m[1])));
    if (issueNumbers.size > 20) { contextComplete = false; syncErrors.push("Linked issue context exceeds the 20-issue limit"); }
    for (const issue of [...issueNumbers].slice(0, 20)) {
      const data = await optional(`issue #${issue}`, this.get<{ title: string; body: string | null }>(`${root}/issues/${issue}`), null, true);
      if (data) issues.push({ number: issue, title: data.title, body: data.body ?? "" });
    }
    const regressionRefs: string[] = [];
    let auditComplete = false;
    const branch = cfg.branches[repo] ?? r.default_branch;
    if (p.merged_at && p.base.ref === branch && p.merge_commit_sha) {
      const survivalEnd = new Date(Date.parse(p.merged_at) + cfg.survival_days * 86400000).toISOString();
      const [trunk, timeline] = await Promise.all([
        optional("survival commits", this.pages<{ sha: string; html_url: string; commit: { message: string } }>(`${root}/commits?sha=${encodeURIComponent(branch)}&since=${encodeURIComponent(p.merged_at)}&until=${encodeURIComponent(survivalEnd)}`), null),
        optional("survival timeline", this.pages<{ event: string; created_at?: string; source?: { issue?: { html_url: string; state: string; labels?: { name: string }[] } } }>(`${root}/issues/${number}/timeline`), null),
      ]);
      for (const commit of trunk ?? []) if (commit.commit.message.toLowerCase().includes(`this reverts commit ${p.merge_commit_sha.toLowerCase()}`)) regressionRefs.push(commit.html_url);
      for (const event of timeline ?? []) {
        const issue = event.source?.issue;
        if (event.created_at && event.created_at >= p.merged_at && event.created_at <= survivalEnd && issue?.labels?.some(l => /^(regression|hotfix|revert)$/i.test(l.name))) regressionRefs.push(issue.html_url);
      }
      auditComplete = trunk !== null && timeline !== null;
    }
    const integrityFindings: string[] = [];
    for (const file of files) {
      const patch = file.patch ?? "";
      if (/^\+(?!\+).*(?:\.skip\s*\(|@(?:Ignore|Disabled)|pytest\.mark\.skip|eslint-disable|noqa)/m.test(patch)) integrityFindings.push(`${file.filename}: added skip or rule suppression`);
      if (/^-(?!-).*\b(?:assert|expect\s*\()/m.test(patch)) integrityFindings.push(`${file.filename}: removed assertion; verifier review required`);
      if (file.status === "removed" && /(?:test|spec)/i.test(file.filename)) integrityFindings.push(`${file.filename}: removed test file`);
    }
    return {
      id: deliveryId(r.id, p.number), repo_id: String(r.id), repo: r.full_name, number: p.number,
      url: p.html_url, title: p.title, body: p.body ?? "", state: p.state,
      created_at: p.created_at, updated_at: p.updated_at, closed_at: p.closed_at,
      merged_at: p.merged_at, merge_sha: p.merged_at ? p.merge_commit_sha : null,
      base_sha: p.base.sha, head_sha: p.head.sha, base_branch: p.base.ref, delivery_branch: branch,
      synced_at: new Date().toISOString(), commits: commits.map(c => c.sha),
      context_complete: contextComplete, sync_errors: syncErrors,
      checks: checks.map(c => ({ name: c.name, app_id: c.app?.id ?? null, sha: c.head_sha, conclusion: c.conclusion, url: c.html_url })),
      files: files.map(f => ({ filename: f.filename, status: f.status, additions: f.additions, deletions: f.deletions, ...(f.patch ? { patch: f.patch } : {}) })),
      linked_issues: issues, audit_complete: auditComplete, regression_refs: regressionRefs, integrity_findings: integrityFindings,
    };
  }
  async readFile(repo: string, sha: string, file: string): Promise<unknown> {
    if (!file || file.startsWith("/") || file.split("/").some(p => p === ".." || p === ".")) throw new Error("invalid repository path");
    const data = await this.get<{ type: string; encoding?: string; content?: string; size?: number }>(`/repos/${repo}/contents/${file.split("/").map(encodeURIComponent).join("/")}?ref=${sha}`);
    if (data.type !== "file" || data.encoding !== "base64" || !data.content) return { unavailable: "not a readable text file" };
    const text = Buffer.from(data.content, "base64").toString("utf8");
    return { path: file, revision: sha, content: text.slice(0, 30000), truncated: text.length > 30000 };
  }
  async listFiles(repo: string, sha: string, query: string): Promise<unknown> {
    const tree = await this.get<{ truncated: boolean; tree: { path: string; type: string }[] }>(`/repos/${repo}/git/trees/${sha}?recursive=1`);
    const paths = tree.tree.filter(f => f.type === "blob" && f.path.toLowerCase().includes(query.toLowerCase()));
    return { paths: paths.slice(0, 300).map(f => f.path), truncated: tree.truncated || paths.length > 300 };
  }
}

export function allowedRepo(repo: string, cfg: DeliveryConfig): boolean { return cfg.repos.some(r => r.toLowerCase() === repo.toLowerCase()); }
export function signatureValid(body: string, signature: string | null, secret: string | undefined): boolean {
  if (!secret || !signature || !/^sha256=[0-9a-f]{64}$/.test(signature)) return false;
  const expected = `sha256=${crypto.createHmac("sha256", secret).update(body).digest("hex")}`;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
}
export function ingestWebhook(id: string, event: string, payload: unknown, cfg: DeliveryConfig, storePath?: string): boolean {
  const envelope = z.object({ repository: z.object({ full_name: z.string() }), number: z.number().int().optional() }).parse(payload);
  if (!allowedRepo(envelope.repository.full_name, cfg)) throw new Error("repository is not enabled");
  const repo = envelope.repository.full_name;
  const jobs = event === "pull_request" && envelope.number
    ? [{ kind: "github-pr", payload: { repo, number: envelope.number, live: true } }]
    : ["check_run", "check_suite", "pull_request_review", "push", "issues", "issue_comment"].includes(event)
      ? [{ kind: "github-sync", payload: { repo } }] : [];
  return receiveWebhook(id, event, payload, jobs, storePath);
}

export async function syncRepository(repo: string, opts: { cfg?: DeliveryConfig; client?: GitHubClient; since?: string; storePath?: string } = {}): Promise<PullRequestSnapshot[]> {
  const cfg = opts.cfg ?? deliveryConfig();
  if (!allowedRepo(repo, cfg)) throw new Error("repository is not enabled");
  const client = opts.client ?? new GitHubClient(cfg.github_token, fetch, cfg.github_accounts);
  const started = new Date().toISOString();
  const prior = withStore(db => getOffset(db, "delivery-github", repo), opts.storePath);
  // An operator can resume collection after a frozen historical import without
  // re-auditing every old PR. Explicit historical syncs can widen that boundary.
  const floor = cfg.sync_since && opts.since
    ? (Date.parse(opts.since) < Date.parse(cfg.sync_since) ? opts.since : cfg.sync_since)
    : cfg.sync_since;
  const since = opts.since ?? (prior
    ? new Date(Math.max(Date.parse(prior) - 3600000, floor ? Date.parse(floor) : 0)).toISOString()
    : floor ?? new Date(Date.now() - 30 * 86400000).toISOString());
  const numbers = new Set<number>();
  let exhausted = false;
  for (let page = 1; page <= 100; page++) {
    const list = await client.get<{ number: number; updated_at: string }[]>(`/repos/${repo}/pulls?state=all&sort=updated&direction=desc&per_page=100&page=${page}`);
    for (const pr of list) if (pr.updated_at >= since) numbers.add(pr.number);
    if (list.length < 100 || list.some(pr => pr.updated_at < since)) { exhausted = true; break; }
  }
  if (!exhausted) throw new Error("GitHub sync pagination limit reached; cursor was not advanced");
  // CI and survival evidence can change without bumping the PR's updated_at.
  for (const pr of withStore(snapshots, opts.storePath)) {
    const inScope = !floor || [pr.updated_at, pr.closed_at, pr.merged_at].some(t => t && Date.parse(t) >= Date.parse(floor));
    // Re-reading every closed PR throughout its survival window on each poll
    // exhausts GitHub's quota. Updated/open PRs still refresh on every poll.
    const survivalDue = Date.parse(started) - Date.parse(pr.synced_at) >= 3600000;
    if (pr.repo.toLowerCase() === repo.toLowerCase() && (pr.state === "open" || (inScope && (pr.context_complete === false || pr.sync_errors?.length || (survivalDue && pr.merged_at && pr.base_branch === pr.delivery_branch && (!pr.audit_complete || Date.parse(pr.synced_at) < Date.parse(pr.merged_at) + cfg.survival_days * 86400000)))))) numbers.add(pr.number);
  }
  const results: PullRequestSnapshot[] = [];
  for (const number of numbers) {
    const snapshot = await client.snapshot(repo, number, cfg);
    saveSnapshot(snapshot, opts.storePath);
    results.push(snapshot);
  }
  const errors = results.flatMap(p => (p.sync_errors ?? []).map(e => `#${p.number} ${e}`));
  if (errors.length) throw new Error(`PR metadata saved; evidence sync incomplete: ${errors.join("; ")}`);
  withStore(db => putOffset(db, "delivery-github", repo, started), opts.storePath);
  return results;
}
