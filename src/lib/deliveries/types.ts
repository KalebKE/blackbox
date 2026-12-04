import { z } from "zod";

export const RUBRIC_VERSION = "expert-hours-v1";
export const shaSchema = z.string().regex(/^[0-9a-f]{40,64}$/i);
export const githubReferenceSchema = z.object({
  repository_id: z.string().min(1), pull_request: z.number().int().positive(),
}).passthrough();
export const interventionSchema = z.object({
  level: z.number().int().min(0).max(3).nullable(),
  minutes: z.number().nonnegative().nullable().optional(),
}).passthrough();
export interface PullRequestSnapshot {
  id: string; repo_id: string; repo: string; number: number; url: string;
  title: string; body: string; state: "open" | "closed";
  created_at: string; updated_at: string; closed_at: string | null;
  merged_at: string | null; merge_sha: string | null;
  base_sha: string; head_sha: string; base_branch: string; delivery_branch: string;
  synced_at: string;
  context_complete?: boolean;
  sync_errors?: string[];
  /** Context GitHub cannot serve (size caps, diff not_available): permanent, so never retried. */
  context_limits?: string[];
  commits: string[];
  checks: { name: string; app_id: number | null; sha: string; conclusion: string | null; url: string }[];
  integrity_findings: string[];
  audit_complete: boolean;
  regression_refs: string[];
  /** End of the survival window the git pass read through (./survival.ts). */
  survival_observed_through?: string;
  files: { filename: string; status: string; additions: number; deletions: number; patch?: string }[];
  linked_issues: { number: number; title: string; body: string }[];
  supporting_files?: {path:string;revision:string;content:string;purpose:'unchanged-reference'|'complete-changed-file'}[];
}

export const complexityPointsSchema = z.union([z.literal(.5),z.literal(1),z.literal(2),z.literal(3),z.literal(5),z.literal(8),z.literal(13),z.literal(21),z.literal(34)]);
export const assessmentSchema = z.object({
  complexity_points: complexityPointsSchema.optional(),
  uncertainties: z.array(z.string()).max(20).optional(),
  work_breakdown: z.array(z.object({concern:z.string(),category:z.enum(["production","verification","mechanical","generated"])})).max(15).optional(),
  expert_hours: z.object({ low: z.number().positive(), central: z.number().positive(), high: z.number().positive() })
    .refine(h => h.low <= h.central && h.central <= h.high, "hours must be ordered low <= central <= high"),
  task_type: z.enum(["bugfix", "feature", "refactor", "tests", "migration", "maintenance", "mixed"]),
  scope: z.enum(["single-behavior", "component", "multiple-components", "multiple-systems"]),
  reasoning: z.enum(["mechanical", "established-pattern", "substantial-reasoning", "unresolved-design"]),
  localization: z.enum(["explicit", "localized", "exploratory", "unknown"]),
  constraints: z.array(z.string()).max(30),
  rationale: z.string().min(1).max(8000),
  evidence: z.array(z.string().min(1)).min(1).max(50),
  missing_information: z.array(z.string()).max(30),
});
export type Assessment = z.infer<typeof assessmentSchema>;

const gate = z.enum(["pass", "fail", "unknown"]);
export const verificationSchema = z.object({
  event_id: z.string().min(1).max(200), delivery_id: z.string().min(1),
  revision: shaSchema, occurred_at: z.string().datetime({ offset: true }),
  ci: gate.optional(), regression: gate.optional(), test_integrity: gate.optional(),
  intervention_level: z.number().int().min(0).max(3).nullable().optional(),
  human_minutes: z.number().nonnegative().nullable().optional(),
  regression_detected: z.boolean().optional(),
  survival_observed_through: z.string().datetime({ offset: true }).optional(),
  evidence_urls: z.array(z.string().url().refine(url => /^https?:\/\//i.test(url), "evidence must use HTTP(S)")).min(1),
}).strict();
export type Verification = z.infer<typeof verificationSchema>;

export const linkSchema = z.object({
  kind: z.enum(["session", "episode", "work-ref", "usage-event"]),
  source_key: z.string().min(1), delivery_id: z.string().min(1),
});
export type DeliveryLink = z.infer<typeof linkSchema>;
export const groupSchema = z.object({
  group_id: z.string().regex(/^group:[\w.-]+$/),
  delivery_ids: z.array(z.string().min(1)).min(2).max(30),
});
export function deliveryId(repoId: string | number, number: number): string { return `github:${repoId}:${number}`; }
export function effortBand(hours: number): string {
  return hours < .25 ? "<15m" : hours < 1 ? "15–60m" : hours <= 4 ? "1–4h" : ">4h";
}
