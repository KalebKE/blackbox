import { z } from "zod";
import { githubReferenceSchema, interventionSchema } from "../deliveries/types";

/**
 * Runtime boundary for the Agent Loop Telemetry Contract v1.
 *
 * The distributable JSON Schema in contracts/ is the language-neutral
 * contract. These schemas enforce the same required v1 core at ingestion.
 * Every object is passthrough on purpose: v1 producers may add facts without
 * waiting for Blackbox to learn them, and the immutable envelope retains those
 * additions byte-for-byte at the JSON value level.
 */

export const AGENT_LOOP_SCHEMA_VERSION = "1.0" as const;

export const AGENT_LOOP_EVENT_NAMES = [
  "agent_loop.task.admitted",
  "agent_loop.route.decided",
  "agent_loop.run.started",
  "agent_loop.run.completed",
  "agent_loop.evaluation.recorded",
  "agent_loop.task.completed",
  "agent_loop.quality.updated",
] as const;

export type AgentLoopEventName = (typeof AGENT_LOOP_EVENT_NAMES)[number];

const utcDateTime = z
  .string()
  .datetime({ offset: true })
  .refine((value) => /(?:Z|[+-]00:00)$/.test(value), "must be an RFC3339 UTC timestamp");

const producerIdentitySchema = z
  .object({
    name: z.string().min(1),
    version: z.string().min(1),
    environment: z.string().min(1),
  })
  .passthrough();

const loopIdentitySchema = z
  .object({
    name: z.string().min(1),
    version: z.string().min(1),
  })
  .passthrough();

const armSchema = z
  .object({
    arm_id: z.string().min(1),
    model: z.string().min(1),
    provider: z.string().optional(),
    effort: z.string().optional(),
    agent: z.string().optional(),
    runtime: z.string().optional(),
    scaffold_version: z.string().optional(),
    prompt_profile_version: z.string().optional(),
    tool_profile_version: z.string().optional(),
    policy_version: z.string().optional(),
    billing_plan_id: z.string().nullable().optional(),
    billing_mode: z
      .enum(["metered", "subscription", "local", "mixed", "unknown"])
      .optional(),
  })
  .passthrough();

const candidateSchema = armSchema.extend({
  eligible: z.boolean().optional(),
  selection_probability: z.number().min(0).max(1).optional(),
  expected_success: z.number().min(0).max(1).optional(),
  expected_cost_usd: z.number().min(0).optional(),
});

const usageSchema = z
  .object({
    input_tokens: z.number().int().min(0).optional(),
    output_tokens: z.number().int().min(0).optional(),
    cache_read_tokens: z.number().int().min(0).optional(),
    cache_write_tokens: z.number().int().min(0).optional(),
    cache_write_1h_tokens: z.number().int().min(0).optional(),
    reasoning_tokens: z.number().int().min(0).optional(),
    tool_calls: z.number().int().min(0).optional(),
  })
  .passthrough();

const costsSchema = z
  .object({
    charged_usd: z.number().min(0).optional(),
    marginal_usd: z.number().min(0).optional(),
    api_equivalent_usd: z.number().min(0).optional(),
    currency: z.string().min(1).optional(),
    billing_plan_id: z.string().nullable().optional(),
    billing_mode: z
      .enum(["metered", "subscription", "local", "mixed", "unknown"])
      .optional(),
    price_book_version: z.string().nullable().optional(),
  })
  .passthrough();

const payloadSchema = z
  .object({
    workflow: z.object({id:z.string().min(1),version:z.string().min(1),configuration_hash:z.string().regex(/^[a-f0-9]{64}$/)}).optional(),
    github: githubReferenceSchema.optional(),
    human_intervention: interventionSchema.optional(),
    replaces_local_sessions: z.array(z.object({ source: z.string().min(1), session_id: z.string().min(1) }).passthrough()).optional(),
    selected: armSchema.optional(),
    arm: armSchema.optional(),
    candidates: z.array(candidateSchema).optional(),
    selection_probability: z.number().min(0).max(1).optional(),
    policy: z
      .object({ name: z.string().optional(), version: z.string().optional() })
      .passthrough()
      .optional(),
    budgets: z
      .object({
        input_tokens: z.number().int().min(0).optional(),
        output_tokens: z.number().int().min(0).optional(),
        total_tokens: z.number().int().min(0).optional(),
        cost_usd: z.number().min(0).optional(),
        duration_ms: z.number().int().min(0).optional(),
      })
      .passthrough()
      .optional(),
    usage: usageSchema.optional(),
    costs: costsSchema.optional(),
    status: z.string().optional(),
    success: z.boolean().optional(),
    verdict: z.string().optional(),
    score: z.number().optional(),
    duration_ms: z.number().int().min(0).optional(),
    repo: z.string().optional(),
    task_type: z.string().optional(),
    delivered_ref: z.string().optional(),
    merge_sha: z.string().optional(),
    metrics: z.record(z.string(), z.unknown()).optional(),
    quality: z.record(z.string(), z.unknown()).optional(),
    error: z.string().nullable().optional(),
  })
  .passthrough();

export const observationSchema = z
  .object({
    schema_version: z.literal(AGENT_LOOP_SCHEMA_VERSION),
    event_id: z.string().min(1),
    event_name: z.enum(AGENT_LOOP_EVENT_NAMES),
    occurred_at: utcDateTime,
    producer: producerIdentitySchema,
    loop: loopIdentitySchema,
    task_id: z.string().min(1),
    episode_id: z.string().min(1),
    attempt_id: z.string().nullable().optional(),
    run_id: z.string().nullable().optional(),
    stage: z.string().nullable().optional(),
    trace_id: z.string().nullable().optional(),
    span_id: z.string().nullable().optional(),
    attributes: z.record(z.string(), z.unknown()),
    payload: payloadSchema,
  })
  .passthrough()
  .superRefine((observation, ctx) => {
    const requirePayload = (key: "selected" | "status" | "success" | "verdict"): void => {
      if (observation.payload[key] === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["payload", key],
          message: `${key} is required for ${observation.event_name}`,
        });
      }
    };

    if (observation.event_name === "agent_loop.route.decided") requirePayload("selected");
    if (
      observation.event_name === "agent_loop.run.started" ||
      observation.event_name === "agent_loop.run.completed"
    ) {
      if (!observation.run_id) {
        ctx.addIssue({
          code: "custom",
          path: ["run_id"],
          message: `run_id is required for ${observation.event_name}`,
        });
      }
    }
    if (observation.event_name === "agent_loop.run.completed") requirePayload("status");
    if (observation.event_name === "agent_loop.evaluation.recorded")
      requirePayload("verdict");
    if (observation.event_name === "agent_loop.task.completed") {
      requirePayload("status");
      requirePayload("success");
    }
  });

export const batchEnvelopeSchema = z
  .object({
    schema_version: z.literal(AGENT_LOOP_SCHEMA_VERSION),
    observations: z.array(z.unknown()).min(1).max(500),
  })
  .passthrough();

export type AgentLoopObservation = z.infer<typeof observationSchema>;

export interface ValidationError {
  path: string;
  message: string;
}

export function validationErrors(error: z.ZodError): ValidationError[] {
  return error.issues.map((issue) => ({
    path: issue.path.join("."),
    message: issue.message,
  }));
}
