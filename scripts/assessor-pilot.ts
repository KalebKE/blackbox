/** Reproducible, isolated live assessor experiment. Never changes the user's main ledger/config. */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { GitHubClient, type Fetcher } from '../src/lib/deliveries/github';
import { deliveryConfigSchema, ASSESSOR_PROVIDERS } from '../src/lib/deliveries/config';
import { saveSnapshot } from '../src/lib/deliveries/ledger';
import { assessGroup, assessmentHash } from '../src/lib/deliveries/assessor';
import type { PullRequestSnapshot } from '../src/lib/deliveries/types';

type Model = { provider: 'deepinfra' | 'openrouter'; model: string; input_per_million: number; output_per_million: number };
type Manifest = { repo: string; prs: number[]; trials: number; budget_usd: number; models: Model[] };
async function main() {
  const argv = process.argv.slice(2);
  const value = (flag: string) => argv[argv.indexOf(flag) + 1];
  if (!argv.includes('--manifest')) throw new Error('usage: tsx scripts/assessor-pilot.ts --manifest FILE [--out DIR] [--prepare]');
  const manifest: Manifest = JSON.parse(fs.readFileSync(value('--manifest'), 'utf8'));
  if (!manifest.prs.length || !manifest.models.length || !Number.isInteger(manifest.trials) || manifest.trials < 1 || !Number.isFinite(manifest.budget_usd) || manifest.budget_usd <= 0) throw new Error('invalid experiment manifest');
  const out = argv.includes('--out') ? path.resolve(value('--out')) : path.join(os.homedir(), '.blackbox', 'experiments', new Date().toISOString().replace(/[:.]/g, '-'));
  fs.mkdirSync(out, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify(manifest, null, 2));
  const storePath = path.join(out, 'assessments.db');
  const githubToken = process.env.BLACKBOX_GITHUB_TOKEN ?? execFileSync('gh', ['auth', 'token'], { encoding: 'utf8' }).trim();
  const cache = new Map<string, Promise<string>>();
  const cached: Fetcher = async (url, init) => {
    const key = String(url);
    if (!cache.has(key)) cache.set(key, fetch(url, init).then(async response => {
      if (!response.ok) throw new Error(`GitHub HTTP ${response.status}`);
      return response.text();
    }));
    return new Response(await cache.get(key), { headers: { 'content-type': 'application/json' } });
  };
  const client = new GitHubClient(githubToken, cached);
  const cfg = deliveryConfigSchema.parse({ repos: [manifest.repo] });
  const inputPath = path.join(out, 'inputs.json');
  const snapshots: PullRequestSnapshot[] = fs.existsSync(inputPath) ? JSON.parse(fs.readFileSync(inputPath, 'utf8')) : [];
  if (!snapshots.length) {
    for (const n of manifest.prs) {
      const snapshot = await client.snapshot(manifest.repo, n, cfg);
      if (snapshot.context_complete === false) throw new Error(`PR ${n}: incomplete code context`);
      snapshots.push(snapshot);
    }
    fs.writeFileSync(inputPath, JSON.stringify(snapshots, null, 2));
  }
  for (const p of snapshots) saveSnapshot(p, storePath);
  console.log(JSON.stringify({ out, inputs: snapshots.map(p => ({ number: p.number, title: p.title, fingerprint: assessmentHash([p]) })) }));
  if (argv.includes('--prepare')) return;
  let spent = 0, reserved = 0;
  const resultsPath = path.join(out, 'results.jsonl');
  const prior = fs.existsSync(resultsPath) ? fs.readFileSync(resultsPath, 'utf8').trim().split('\n').filter(Boolean).map(s => JSON.parse(s)) : [];
  spent = prior.reduce((sum, r) => sum + (r.metered_cost_usd ?? 0), 0);
  const jobs = manifest.prs.flatMap(pr => manifest.models.flatMap(model => Array.from({ length: manifest.trials }, (_, trial) => ({ pr, ...model, trial: trial + 1 }))));
  let cursor = 0;
  async function worker() {
    while (cursor < jobs.length) {
      const job = jobs[cursor++];
      if (prior.some(r => r.pr === job.pr && r.provider === job.provider && r.model === job.model && r.trial === job.trial)) continue;
      const key = process.env[ASSESSOR_PROVIDERS[job.provider].key_env];
      if (!key) throw new Error(`missing ${job.provider} key`);
      const p = snapshots.find(p => p.number === job.pr)!;
      const calls: unknown[] = [];
      let runCost = 0;
      const meter: Fetcher = async (url, init) => {
        const request = JSON.parse(String(init?.body));
        // Reserve a conservative token upper bound before dispatch; unknown billed usage retains the reservation.
        const bound = (Buffer.byteLength(String(init?.body)) * job.input_per_million + request.max_tokens * job.output_per_million) / 1e6;
        if (spent + reserved + bound > manifest.budget_usd) throw new Error('experiment budget exhausted');
        reserved += bound;
        const response = await fetch(url, init);
        const raw = await response.clone().json().catch(() => null);
        const u = raw?.usage;
        const known = typeof u?.prompt_tokens === 'number' && typeof u?.completion_tokens === 'number';
        const cost = known ? (u.prompt_tokens * job.input_per_million + u.completion_tokens * job.output_per_million) / 1e6 : response.status === 401 ? 0 : bound;
        reserved -= bound; spent += cost; runCost += cost;
        calls.push({ request, response: raw, http_status: response.status, usage_cost_usd: known ? cost : null, reserved_cost_usd: known ? null : bound });
        return response;
      };
      const config = deliveryConfigSchema.parse({ repos: [manifest.repo], assessor: { ...job, url: ASSESSOR_PROVIDERS[job.provider].url, key, max_turns: 8, max_output_tokens: 4096, max_context_chars: 120000, timeout_seconds: 180 } });
      const started = Date.now();
      const row = await assessGroup(p.id, { cfg: config, client, fetcher: meter, storePath });
      const result = { ...job, elapsed_seconds: (Date.now() - started) / 1000, metered_cost_usd: runCost, row, assessment: JSON.parse(row.result_json) };
      fs.appendFileSync(resultsPath, JSON.stringify(result) + '\n');
      fs.writeFileSync(path.join(out, `${job.pr}-${job.provider}-${job.model.replace(/[^\w.-]/g, '_')}-${job.trial}.trace.json`), JSON.stringify(calls, null, 2));
      console.log(JSON.stringify({ pr: job.pr, model: job.model, trial: job.trial, status: row.status, error: row.error, hours: result.assessment?.expert_hours?.central, spent_usd: +spent.toFixed(4) }));
    }
  }
  await Promise.all([worker(), worker(), worker()]);
  console.log(JSON.stringify({ complete: true, runs: jobs.length, estimated_cost_upper_usd: spent, out }));
}
main().catch(e => { console.error(e instanceof Error ? e.message : 'experiment failed'); process.exitCode = 1; });
