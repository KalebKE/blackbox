import crypto from "node:crypto";
import type Database from "better-sqlite3";
import { withStore } from "../store";
import {
  AGENT_LOOP_SCHEMA_VERSION,
  batchEnvelopeSchema,
  observationSchema,
  validationErrors,
  type AgentLoopObservation,
  type ValidationError,
} from "./contract";
import { rebuildAgentLoopProjections, type ProjectionCounts } from "./projections";

export type ObservationIngestStatus = "accepted" | "duplicate" | "rejected";

export interface ObservationIngestResult {
  index: number;
  event_id: string | null;
  status: ObservationIngestStatus;
  errors?: ValidationError[];
}

export interface RejectedObservation {
  event_id: string | null;
  code: "invalid_observation" | "event_id_collision" | "invalid_envelope";
  message: string;
}

export interface BatchIngestResult {
  schema_version: typeof AGENT_LOOP_SCHEMA_VERSION;
  accepted: number;
  duplicates: number;
  rejected: RejectedObservation[];
  rejected_count: number;
  results: ObservationIngestResult[];
  projections: ProjectionCounts | null;
}

export type BatchEnvelopeError = {
  schema_version: typeof AGENT_LOOP_SCHEMA_VERSION;
  accepted: 0;
  duplicates: 0;
  rejected: RejectedObservation[];
  rejected_count: number;
  errors: ValidationError[];
};

type CheckedObservation =
  | {
      valid: false;
      index: number;
      event_id: string | null;
      status: "rejected";
      errors: ValidationError[];
    }
  | {
      valid: true;
      index: number;
      observation: AgentLoopObservation;
      hash: string;
    };

/** Canonical JSON makes idempotence independent of object key order. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => [key, canonical(item)]),
  );
}

function contentHash(observation: AgentLoopObservation): string {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(canonical(observation)))
    .digest("hex");
}

function insertObservation(
  db: Database.Database,
  observation: AgentLoopObservation,
  hash: string,
): void {
  db.prepare(
    `INSERT INTO agent_loop_observations
       (event_id, schema_version, event_name, occurred_at, producer_name,
        producer_version, producer_environment, loop_name, loop_version,
        task_id, episode_id, attempt_id, run_id, stage, trace_id, span_id,
        attributes_json, payload_json, envelope_json, content_sha256, received_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    observation.event_id,
    observation.schema_version,
    observation.event_name,
    observation.occurred_at,
    observation.producer.name,
    observation.producer.version,
    observation.producer.environment,
    observation.loop.name,
    observation.loop.version,
    observation.task_id,
    observation.episode_id,
    observation.attempt_id ?? null,
    observation.run_id ?? null,
    observation.stage ?? null,
    observation.trace_id ?? null,
    observation.span_id ?? null,
    JSON.stringify(observation.attributes),
    JSON.stringify(observation.payload),
    JSON.stringify(observation),
    hash,
    new Date().toISOString(),
  );
}

/**
 * Ingest independently validated observations on an existing connection.
 *
 * Transport adapters use this entry point so OTLP and the JSON batch fallback
 * share one immutable ledger, collision rule, and projection rebuild. The
 * public JSON envelope remains capped at 500; an OTLP export may contain more
 * records and is decoded before it reaches this function.
 */
export function ingestAgentLoopObservations(
  db: Database.Database,
  observations: unknown[],
  options: { deferProjection?: boolean } = {},
): BatchIngestResult {
  const checked: CheckedObservation[] = observations.map((raw, index) => {
    const parsed = observationSchema.safeParse(raw);
    if (!parsed.success) {
      const eventId =
        typeof raw === "object" && raw !== null
          ? ((raw as Record<string, unknown>).event_id ?? null)
          : null;
      return {
        valid: false,
        index,
        event_id: typeof eventId === "string" ? eventId : null,
        status: "rejected" as const,
        errors: validationErrors(parsed.error),
      };
    }
    return {
      valid: true,
      index,
      observation: parsed.data,
      hash: contentHash(parsed.data),
    };
  });

  let accepted = 0;
  let duplicates = 0;
  const rejected: RejectedObservation[] = [];
  const results: ObservationIngestResult[] = [];

  for (const item of checked) {
    if (!item.valid) {
      rejected.push({
        event_id: item.event_id,
        code: "invalid_observation",
        message: (item.errors ?? [])
          .map((error) => `${error.path}: ${error.message}`)
          .join("; "),
      });
      results.push(item);
      continue;
    }
    const existing = db
      .prepare("SELECT content_sha256 AS hash FROM agent_loop_observations WHERE event_id = ?")
      .get(item.observation.event_id) as { hash: string } | undefined;
    if (existing?.hash === item.hash) {
      duplicates += 1;
      results.push({
        index: item.index,
        event_id: item.observation.event_id,
        status: "duplicate",
      });
    } else if (existing) {
      rejected.push({
        event_id: item.observation.event_id,
        code: "event_id_collision",
        message: "event_id already exists with different immutable content",
      });
      results.push({
        index: item.index,
        event_id: item.observation.event_id,
        status: "rejected",
        errors: [
          {
            path: "event_id",
            message: "event_id already exists with different immutable content",
          },
        ],
      });
    } else {
      insertObservation(db, item.observation, item.hash);
      accepted += 1;
      results.push({
        index: item.index,
        event_id: item.observation.event_id,
        status: "accepted",
      });
    }
  }

  return {
    schema_version: AGENT_LOOP_SCHEMA_VERSION,
    accepted,
    duplicates,
    rejected,
    rejected_count: rejected.length,
    results,
    projections: accepted > 0 && !options.deferProjection ? rebuildAgentLoopProjections(db) : null,
  };
}

/**
 * Validate and ingest up to 500 independent observations.
 *
 * Valid observations commit together and projections rebuild in the same
 * transaction. Invalid rows and event-id collisions are rejected in-place so
 * one bad producer record cannot force a healthy batch to be retried. An exact
 * replay is a duplicate; reusing an event_id for different content is a
 * rejected immutable-id collision.
 */
export function ingestAgentLoopBatch(
  input: unknown,
  dbPath?: string,
): BatchIngestResult | BatchEnvelopeError {
  const envelope = batchEnvelopeSchema.safeParse(input);
  if (!envelope.success) {
    const count =
      typeof input === "object" &&
      input !== null &&
      Array.isArray((input as Record<string, unknown>).observations)
        ? (input as { observations: unknown[] }).observations.length
        : 0;
    const errors = validationErrors(envelope.error);
    const rejected = Array.from({ length: Math.max(count, 1) }, (_, index) => {
      const observations =
        typeof input === "object" &&
        input !== null &&
        Array.isArray((input as Record<string, unknown>).observations)
          ? ((input as Record<string, unknown>).observations as unknown[])
          : [];
      const raw = observations[index];
      const eventId =
        typeof raw === "object" && raw !== null
          ? (raw as Record<string, unknown>).event_id
          : null;
      return {
        event_id: typeof eventId === "string" ? eventId : null,
        code: "invalid_envelope" as const,
        message: errors.map((error) => `${error.path}: ${error.message}`).join("; "),
      };
    });
    return {
      schema_version: AGENT_LOOP_SCHEMA_VERSION,
      accepted: 0,
      duplicates: 0,
      rejected,
      rejected_count: rejected.length,
      errors,
    };
  }

  return withStore((db) => {
    const result = db.transaction(() =>
      ingestAgentLoopObservations(db, envelope.data.observations),
    );
    return result();
  }, dbPath);
}
