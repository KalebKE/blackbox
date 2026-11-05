import { deliveryConfigSchema } from "@/lib/deliveries/config";
import type { Assessment, PullRequestSnapshot, Verification } from "@/lib/deliveries/types";

export const cfg = deliveryConfigSchema.parse({ repos: ["acme/app"], hourly_rate_usd: 100,
  assessor: { enabled: true, url: "http://localhost:9999/v1/chat/completions", model: "independent-assessor", input_per_million: 1, output_per_million: 2 } });
export function pr(number = 1, patch: Partial<PullRequestSnapshot> = {}): PullRequestSnapshot {
  return { id: `github:42:${number}`, repo_id: "42", repo: "acme/app", number, url: `https://github.com/acme/app/pull/${number}`,
    title: "Fix invalid cache lookup", body: "Handle a missing key and preserve existing behavior. Fixes #7",
    state: "closed", created_at: "2026-10-30T00:00:00.000Z", updated_at: "2026-11-01T00:00:00.000Z",
    closed_at: "2026-11-01T00:00:00.000Z", merged_at: "2026-11-01T00:00:00.000Z", merge_sha: "a".repeat(40),
    base_sha: "b".repeat(40), head_sha: "c".repeat(40), base_branch: "main", delivery_branch: "main",
    synced_at: "2026-11-10T00:00:00.000Z", commits: ["c".repeat(40)], checks: [],
    audit_complete: true, integrity_findings: [], regression_refs: [],
    files: [{ filename: "src/cache.ts", status: "modified", additions: 1, deletions: 1, patch: "-return cache[key].value;\n+return cache[key]?.value;" }], linked_issues: [], ...patch };
}
export function evidence(p = pr(), patch: Partial<Verification> = {}): Verification {
  return { event_id: `verification:${p.id}`, delivery_id: p.id, revision: p.head_sha,
    occurred_at: "2026-11-10T00:00:00.000Z", ci: "pass", regression: "pass", test_integrity: "pass",
    intervention_level: 0, human_minutes: 0, evidence_urls: ["https://github.com/acme/app/actions/runs/1"], ...patch };
}
export const assessment: Assessment = { expert_hours: { low: .5, central: 1, high: 2 }, task_type: "bugfix", scope: "component", reasoning: "established-pattern", localization: "explicit", constraints: ["Preserve missing-key semantics"], rationale: "Localized cache fix with regression verification.", evidence: ["src/cache.ts"], missing_information: [] };
export function observation(id: string, event: string, payload: object, extra: object = {}) {
  return { schema_version: "1.0", event_id: id, event_name: event, occurred_at: "2026-10-31T00:00:00Z",
    producer: { name: "any-agent", version: "1", environment: "test" }, loop: { name: "coding", version: "1" },
    task_id: "task", episode_id: "episode", attributes: {}, payload, ...extra };
}
