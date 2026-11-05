import { teamMode } from "../team/config";
import { requireTeam } from "../team/auth";
import { ingestTeamObservations } from "../team/observations";
import crypto from "node:crypto";
import { gunzipSync } from "node:zlib";
import type Database from "better-sqlite3";
import { agentLoopApiConfig } from "../config";
import { withStore } from "../store";
import { requireAgentLoopAuth } from "./http-auth";
import { ingestAgentLoopObservations } from "./ingest";
import {
  decodeOtlpProtobuf,
  encodeOtlpProtobufError,
  encodeOtlpProtobufResponse,
} from "./otlp-proto";

type JsonObject = Record<string, unknown>;
export type OtlpSignal = "logs" | "traces";
type OtlpTransport = "otlp_http_json" | "otlp_http_protobuf";
type RecordStatus = "accepted" | "duplicate" | "opaque" | "quarantined";

interface NormalizedRecord {
  index: number;
  signal: OtlpSignal;
  observedAt: string | null;
  traceId: string | null;
  spanId: string | null;
  attributes: JsonObject;
  body: unknown;
  canonical: JsonObject | null;
  candidate: boolean;
}

interface RecordMetadata {
  serviceName: string | null;
  serviceInstanceId: string | null;
  gatewayName: string | null;
  gatewayVersion: string | null;
  gatewayInstance: string | null;
  collectorName: string | null;
  semconvVersion: string | null;
  provider: string | null;
  model: string | null;
  runtime: string | null;
  armId: string | null;
  effort: string | null;
  agent: string | null;
  replayCursor: string | null;
  replayLagEvents: number | null;
  outboxPending: number | null;
  outboxOldestAgeMs: number | null;
  quarantinePending: number | null;
}

interface StoredRecord extends NormalizedRecord, RecordMetadata {
  status: RecordStatus;
  eventId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
}

const TRACE_RETENTION_DAYS = 7;

function object(value: unknown): JsonObject | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function jsonSafe(value: unknown): string | null {
  if (value === undefined) return null;
  try {
    return JSON.stringify(value);
  } catch {
    return JSON.stringify(String(value));
  }
}

function anyValue(raw: unknown): unknown {
  const value = object(raw);
  if (!value) return null;
  if ("stringValue" in value) return String(value.stringValue ?? "");
  if ("boolValue" in value) return Boolean(value.boolValue);
  if ("intValue" in value) {
    const number = Number(value.intValue);
    return Number.isSafeInteger(number) ? number : String(value.intValue);
  }
  if ("doubleValue" in value) return Number(value.doubleValue);
  if ("bytesValue" in value) {
    const bytes = value.bytesValue;
    return Buffer.isBuffer(bytes)
      ? bytes.toString("base64")
      : typeof bytes === "string"
        ? bytes
        : "";
  }
  const list = object(value.arrayValue);
  if (list) return array(list.values).map(anyValue);
  const kvlist = object(value.kvlistValue);
  if (kvlist) return attributes(kvlist.values);
  return null;
}

function attributes(raw: unknown): JsonObject {
  const result: JsonObject = {};
  for (const item of array(raw)) {
    const kv = object(item);
    if (!kv || typeof kv.key !== "string") continue;
    result[kv.key] = anyValue(kv.value);
  }
  return result;
}

function scopeAttributes(scope: unknown): JsonObject {
  const raw = object(scope);
  if (!raw) return {};
  const result = attributes(raw.attributes);
  if (typeof raw.name === "string" && raw.name) result["otel.scope.name"] = raw.name;
  if (typeof raw.version === "string" && raw.version)
    result["otel.scope.version"] = raw.version;
  return result;
}

function hexId(value: unknown): string | null {
  if (Buffer.isBuffer(value)) return value.length > 0 ? value.toString("hex") : null;
  if (value instanceof Uint8Array)
    return value.length > 0 ? Buffer.from(value).toString("hex") : null;
  return typeof value === "string" && value.length > 0 ? value.toLowerCase() : null;
}

function timestamp(nanos: unknown): string | null {
  if (nanos === undefined || nanos === null || nanos === "" || nanos === "0") return null;
  try {
    const milliseconds = Number(BigInt(String(nanos)) / BigInt(1_000_000));
    if (!Number.isFinite(milliseconds)) return null;
    const result = new Date(milliseconds);
    return Number.isNaN(result.valueOf()) ? null : result.toISOString();
  } catch {
    return null;
  }
}

function canonicalBody(body: unknown): { value: JsonObject | null; candidate: boolean } {
  if (typeof body === "string") {
    const trimmed = body.trim();
    if (!trimmed.startsWith("{")) return { value: null, candidate: false };
    try {
      const parsed = object(JSON.parse(trimmed));
      if (!parsed) return { value: null, candidate: false };
      return canonicalBody(parsed);
    } catch {
      return { value: null, candidate: false };
    }
  }
  const parsed = object(body);
  if (!parsed) return { value: null, candidate: false };
  const candidate =
    "schema_version" in parsed &&
    typeof parsed.event_id === "string" &&
    typeof parsed.event_name === "string" &&
    parsed.event_name.startsWith("agent_loop.");
  return { value: candidate ? parsed : null, candidate };
}

function normalizedLogs(root: JsonObject): NormalizedRecord[] {
  const records: NormalizedRecord[] = [];
  let index = 0;
  for (const resourceItem of array(root.resourceLogs)) {
    const resourceLogs = object(resourceItem);
    if (!resourceLogs) continue;
    const resource = object(resourceLogs.resource);
    const resourceAttrs = attributes(resource?.attributes);
    for (const scopeItem of array(resourceLogs.scopeLogs)) {
      const scopeLogs = object(scopeItem);
      if (!scopeLogs) continue;
      const shared = { ...resourceAttrs, ...scopeAttributes(scopeLogs.scope) };
      if (typeof resourceLogs.schemaUrl === "string" && resourceLogs.schemaUrl)
        shared["otel.resource.schema_url"] = resourceLogs.schemaUrl;
      if (typeof scopeLogs.schemaUrl === "string" && scopeLogs.schemaUrl)
        shared["otel.scope.schema_url"] = scopeLogs.schemaUrl;
      for (const item of array(scopeLogs.logRecords)) {
        const log = object(item);
        if (!log) continue;
        const body = anyValue(log.body);
        const canonical = canonicalBody(body);
        records.push({
          index: index++,
          signal: "logs",
          observedAt:
            timestamp(log.timeUnixNano) ?? timestamp(log.observedTimeUnixNano),
          traceId: hexId(log.traceId),
          spanId: hexId(log.spanId),
          attributes: { ...shared, ...attributes(log.attributes) },
          body,
          canonical: canonical.value,
          candidate: canonical.candidate,
        });
      }
    }
  }
  return records;
}

function normalizedTraces(root: JsonObject): NormalizedRecord[] {
  const records: NormalizedRecord[] = [];
  let index = 0;
  for (const resourceItem of array(root.resourceSpans)) {
    const resourceSpans = object(resourceItem);
    if (!resourceSpans) continue;
    const resource = object(resourceSpans.resource);
    const resourceAttrs = attributes(resource?.attributes);
    for (const scopeItem of array(resourceSpans.scopeSpans)) {
      const scopeSpans = object(scopeItem);
      if (!scopeSpans) continue;
      const shared = { ...resourceAttrs, ...scopeAttributes(scopeSpans.scope) };
      if (typeof resourceSpans.schemaUrl === "string" && resourceSpans.schemaUrl)
        shared["otel.resource.schema_url"] = resourceSpans.schemaUrl;
      if (typeof scopeSpans.schemaUrl === "string" && scopeSpans.schemaUrl)
        shared["otel.scope.schema_url"] = scopeSpans.schemaUrl;
      for (const item of array(scopeSpans.spans)) {
        const span = object(item);
        if (!span) continue;
        const attrs = { ...shared, ...attributes(span.attributes) };
        if (typeof span.name === "string") attrs["otel.span.name"] = span.name;
        records.push({
          index: index++,
          signal: "traces",
          observedAt: timestamp(span.startTimeUnixNano),
          traceId: hexId(span.traceId),
          spanId: hexId(span.spanId),
          attributes: attrs,
          body: null,
          canonical: null,
          candidate: false,
        });
      }
    }
  }
  return records;
}

function text(attrs: JsonObject, keys: string[]): string | null {
  for (const key of keys) {
    const value = attrs[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

function integer(attrs: JsonObject, keys: string[]): number | null {
  for (const key of keys) {
    const value = attrs[key];
    if (typeof value !== "number" && typeof value !== "string") continue;
    const number = Number(value);
    if (Number.isSafeInteger(number)) return number;
  }
  return null;
}

function metadata(record: NormalizedRecord, collectorHeader: string | null): RecordMetadata {
  const attrs = record.attributes;
  return {
    serviceName: text(attrs, ["service.name"]),
    serviceInstanceId: text(attrs, ["service.instance.id"]),
    gatewayName: text(attrs, [
      "crew.telemetry.gateway.name",
      "agent_loop.gateway.name",
      "otel.gateway.name",
      "gateway.name",
    ]),
    gatewayVersion: text(attrs, ["crew.telemetry.gateway.version"]),
    gatewayInstance: text(attrs, ["crew.telemetry.gateway.instance"]),
    collectorName:
      text(attrs, ["agent_loop.collector.name", "otel.collector.name", "collector.name"]) ??
      collectorHeader,
    semconvVersion: text(attrs, ["crew.semconv.version"]),
    provider: text(attrs, ["gen_ai.provider.name", "gen_ai.system", "provider"]),
    model: text(attrs, ["gen_ai.response.model", "gen_ai.request.model", "model"]),
    runtime: text(attrs, ["crew.runtime.name", "agent.runtime", "process.runtime.name", "runtime"]),
    armId: text(attrs, ["crew.arm.id"]),
    effort: text(attrs, ["crew.model.effort"]),
    agent: text(attrs, ["crew.agent.name"]),
    replayCursor: text(attrs, ["crew.telemetry.replay.cursor", "agent_loop.replay.cursor"]),
    replayLagEvents: integer(attrs, ["crew.telemetry.replay.lag_events"]),
    outboxPending: integer(attrs, ["crew.telemetry.outbox.pending", "agent_loop.outbox.pending"]),
    outboxOldestAgeMs: integer(attrs, [
      "crew.telemetry.outbox.oldest_age_ms",
      "agent_loop.outbox.oldest_age_ms",
    ]),
    quarantinePending: integer(attrs, [
      "crew.telemetry.quarantine.pending",
      "agent_loop.quarantine.pending",
    ]),
  };
}

function sourceKey(record: StoredRecord & { transport: OtlpTransport }): string {
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify([
        record.signal,
        record.transport,
        record.serviceName,
        record.serviceInstanceId,
        record.gatewayName,
        record.gatewayVersion,
        record.gatewayInstance,
        record.collectorName,
        record.provider,
        record.model,
        record.runtime,
        record.armId,
        record.effort,
        record.agent,
      ]),
    )
    .digest("hex");
}

function updateHealth(
  db: Database.Database,
  records: Array<StoredRecord & { transport: OtlpTransport }>,
  receivedAt: string,
): void {
  const record = [...records].sort((a, b) =>
    (a.observedAt ?? "").localeCompare(b.observedAt ?? ""),
  ).at(-1)!;
  const counts = {
    accepted: records.filter((item) => item.status === "accepted").length,
    duplicates: records.filter((item) => item.status === "duplicate").length,
    opaque: records.filter((item) => item.status === "opaque").length,
    quarantined: records.filter((item) => item.status === "quarantined").length,
  };
  db.prepare(
    `INSERT INTO agent_loop_transport_health
       (source_key, transport, signal, service_name, service_instance_id,
        gateway_name, gateway_version, gateway_instance, collector_name,
        semconv_version, provider, model, runtime, arm_id, effort, agent, latest_receipt_at,
        latest_observed_at, latest_replay_cursor, replay_lag_events,
        outbox_pending, outbox_oldest_age_ms, quarantine_pending, receipts,
        records, accepted, duplicates, opaque, quarantined)
     VALUES (@source_key,@transport,@signal,@service_name,@service_instance_id,
        @gateway_name,@gateway_version,@gateway_instance,@collector_name,
        @semconv_version,@provider,@model,@runtime,@arm_id,@effort,@agent,@latest_receipt_at,
        @latest_observed_at,@latest_replay_cursor,@replay_lag_events,
        @outbox_pending,@outbox_oldest_age_ms,@quarantine_pending,1,@records,
        @accepted,@duplicates,@opaque,@quarantined)
     ON CONFLICT(source_key) DO UPDATE SET
       semconv_version = COALESCE(excluded.semconv_version, semconv_version),
       latest_receipt_at = MAX(latest_receipt_at, excluded.latest_receipt_at),
       latest_observed_at = CASE
         WHEN excluded.latest_observed_at IS NULL THEN latest_observed_at
         ELSE MAX(COALESCE(latest_observed_at, excluded.latest_observed_at), excluded.latest_observed_at)
       END,
       latest_replay_cursor = COALESCE(excluded.latest_replay_cursor, latest_replay_cursor),
       replay_lag_events = COALESCE(excluded.replay_lag_events, replay_lag_events),
       outbox_pending = COALESCE(excluded.outbox_pending, outbox_pending),
       outbox_oldest_age_ms = COALESCE(excluded.outbox_oldest_age_ms, outbox_oldest_age_ms),
       quarantine_pending = COALESCE(excluded.quarantine_pending, quarantine_pending),
       receipts = receipts + 1,
       records = records + excluded.records,
       accepted = accepted + excluded.accepted,
       duplicates = duplicates + excluded.duplicates,
       opaque = opaque + excluded.opaque,
       quarantined = quarantined + excluded.quarantined`,
  ).run({
    source_key: sourceKey(record),
    transport: record.transport,
    signal: record.signal,
    service_name: record.serviceName,
    service_instance_id: record.serviceInstanceId,
    gateway_name: record.gatewayName,
    gateway_version: record.gatewayVersion,
    gateway_instance: record.gatewayInstance,
    collector_name: record.collectorName,
    semconv_version: record.semconvVersion,
    provider: record.provider,
    model: record.model,
    runtime: record.runtime,
    arm_id: record.armId,
    effort: record.effort,
    agent: record.agent,
    latest_receipt_at: receivedAt,
    latest_observed_at: record.observedAt,
    latest_replay_cursor: record.replayCursor,
    replay_lag_events: record.replayLagEvents,
    outbox_pending: record.outboxPending,
    outbox_oldest_age_ms: record.outboxOldestAgeMs,
    quarantine_pending: record.quarantinePending,
    records: records.length,
    ...counts,
  });
}

/** Purge only ephemeral raw trace-class transport rows after seven days. */
export function deleteExpiredOtlpTraces(
  db: Database.Database,
  now = new Date(),
): { records: number; receipts: number } {
  const cutoff = new Date(now.valueOf() - TRACE_RETENTION_DAYS * 86_400_000).toISOString();
  db.prepare(
    `DELETE FROM agent_loop_quarantine
     WHERE receipt_id IN (
       SELECT receipt_id FROM agent_loop_transport_receipts
       WHERE signal = 'traces' AND received_at < ?
     )`,
  ).run(cutoff);
  const records = db
    .prepare(
      `DELETE FROM agent_loop_transport_records
       WHERE signal = 'traces' AND receipt_id IN (
         SELECT receipt_id FROM agent_loop_transport_receipts
         WHERE signal = 'traces' AND received_at < ?
       )`,
    )
    .run(cutoff).changes;
  const receipts = db
    .prepare(
      `DELETE FROM agent_loop_transport_receipts
       WHERE signal = 'traces' AND received_at < ?`,
    )
    .run(cutoff).changes;
  return { records, receipts };
}

function storeExport(
  db: Database.Database,
  records: NormalizedRecord[],
  signal: OtlpSignal,
  transport: OtlpTransport,
  contentType: string,
  contentEncoding: string | null,
  payloadBytes: number,
  collectorHeader: string | null,
): { rejected: number; message: string } {
  deleteExpiredOtlpTraces(db);
  const canonicalRecords = records.filter((record) => record.canonical !== null);
  const ingest = ingestAgentLoopObservations(
    db,
    canonicalRecords.map((record) => record.canonical),
  );
  const resultByRecord = new Map(
    canonicalRecords.map((record, index) => [record.index, ingest.results[index]]),
  );
  const receivedAt = new Date().toISOString();
  const receiptId = crypto.randomUUID();
  const stored: Array<StoredRecord & { transport: OtlpTransport }> = records.map((record) => {
    const result = resultByRecord.get(record.index);
    const meta = metadata(record, collectorHeader);
    if (result) {
      const rejection = ingest.rejected.find((item) => item.event_id === result.event_id);
      const suppliedVersion = record.canonical?.schema_version;
      const unsupportedVersion =
        typeof suppliedVersion === "string" && suppliedVersion.split(".")[0] !== "1";
      return {
        ...record,
        ...meta,
        transport,
        status: result.status === "rejected" ? "quarantined" : result.status,
        eventId: result.event_id,
        errorCode:
          result.status === "rejected"
            ? unsupportedVersion
              ? "unsupported_schema_version"
              : (rejection?.code ?? "invalid_observation")
            : null,
        errorMessage:
          result.status === "rejected"
            ? unsupportedVersion
              ? `unsupported schema version: ${suppliedVersion}`
              : (rejection?.message ?? "invalid observation")
            : null,
      };
    }
    if (record.candidate) {
      return {
        ...record,
        ...meta,
        transport,
        status: "quarantined",
        eventId:
          typeof record.body === "object" && record.body !== null &&
          typeof (record.body as JsonObject).event_id === "string"
            ? String((record.body as JsonObject).event_id)
            : null,
        errorCode: "invalid_observation",
        errorMessage: "candidate agent_loop.v1 body could not be decoded",
      };
    }
    return {
      ...record,
      ...meta,
      transport,
      status: "opaque",
      eventId: null,
      errorCode: null,
      errorMessage: null,
    };
  });
  const counts = {
    accepted: stored.filter((record) => record.status === "accepted").length,
    duplicates: stored.filter((record) => record.status === "duplicate").length,
    opaque: stored.filter((record) => record.status === "opaque").length,
    quarantined: stored.filter((record) => record.status === "quarantined").length,
  };
  db.prepare(
    `INSERT INTO agent_loop_transport_receipts
       (receipt_id, signal, transport, content_type, content_encoding, received_at,
        payload_bytes, records_received, canonical_accepted, duplicates,
        opaque_records, quarantined_records)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    receiptId,
    signal,
    transport,
    contentType,
    contentEncoding,
    receivedAt,
    payloadBytes,
    stored.length,
    counts.accepted,
    counts.duplicates,
    counts.opaque,
    counts.quarantined,
  );
  const insertRecord = db.prepare(
    `INSERT INTO agent_loop_transport_records
       (receipt_id, record_index, signal, transport, observed_at, trace_id, span_id,
        service_name, service_instance_id, gateway_name, gateway_version,
        gateway_instance, collector_name,
        semconv_version, provider, model, runtime, arm_id, effort, agent,
        replay_cursor, replay_lag_events,
        outbox_pending, outbox_oldest_age_ms, quarantine_pending, event_id, status,
        attributes_json, body_json, error_code, error_message)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  const insertQuarantine = db.prepare(
    `INSERT INTO agent_loop_quarantine
       (receipt_id, record_index, signal, event_id, code, message, raw_json, received_at)
     VALUES (?,?,?,?,?,?,?,?)`,
  );
  for (const record of stored) {
    insertRecord.run(
      receiptId,
      record.index,
      record.signal,
      record.transport,
      record.observedAt,
      record.traceId,
      record.spanId,
      record.serviceName,
      record.serviceInstanceId,
      record.gatewayName,
      record.gatewayVersion,
      record.gatewayInstance,
      record.collectorName,
      record.semconvVersion,
      record.provider,
      record.model,
      record.runtime,
      record.armId,
      record.effort,
      record.agent,
      record.replayCursor,
      record.replayLagEvents,
      record.outboxPending,
      record.outboxOldestAgeMs,
      record.quarantinePending,
      record.eventId,
      record.status,
      JSON.stringify(record.attributes),
      jsonSafe(record.body),
      record.errorCode,
      record.errorMessage,
    );
    if (record.status === "quarantined") {
      insertQuarantine.run(
        receiptId,
        record.index,
        signal,
        record.eventId,
        record.errorCode ?? "invalid_observation",
        record.errorMessage ?? "invalid observation",
        jsonSafe(record.body),
        receivedAt,
      );
    }
  }
  const healthGroups = new Map<string, Array<StoredRecord & { transport: OtlpTransport }>>();
  for (const record of stored) {
    const key = sourceKey(record);
    healthGroups.set(key, [...(healthGroups.get(key) ?? []), record]);
  }
  for (const group of healthGroups.values()) updateHealth(db, group, receivedAt);
  const message = stored
    .filter((record) => record.status === "quarantined")
    .slice(0, 3)
    .map((record) => `record ${record.index}: ${record.errorMessage}`)
    .join("; ");
  return { rejected: counts.quarantined, message };
}

function contentType(req: Request): "json" | "protobuf" | null {
  const value = (req.headers.get("content-type") ?? "").split(";", 1)[0].trim().toLowerCase();
  if (value === "application/json") return "json";
  if (value === "application/x-protobuf") return "protobuf";
  return null;
}

function errorResponse(
  format: "json" | "protobuf",
  status: number,
  message: string,
  code = 3,
  headers: HeadersInit = {},
): Response {
  if (format === "protobuf") {
    return new Response(Buffer.from(encodeOtlpProtobufError(message, code)), {
      status,
      headers: { "content-type": "application/x-protobuf", ...Object.fromEntries(new Headers(headers)) },
    });
  }
  return Response.json({ code, message }, { status, headers });
}

async function requestBytes(req: Request, maxBytes: number): Promise<Uint8Array> {
  const contentLength = Number(req.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maxBytes)
    throw new Error(`OTLP body exceeds ${maxBytes} bytes`);
  const compressed = new Uint8Array(await req.arrayBuffer());
  if (compressed.byteLength > maxBytes) throw new Error(`OTLP body exceeds ${maxBytes} bytes`);
  const encoding = (req.headers.get("content-encoding") ?? "").trim().toLowerCase();
  if (!encoding || encoding === "identity") return compressed;
  if (encoding !== "gzip") throw new Error(`unsupported content encoding: ${encoding}`);
  try {
    return gunzipSync(compressed, { maxOutputLength: maxBytes });
  } catch (error) {
    if (error instanceof Error && /maxOutputLength|larger than/i.test(error.message))
      throw new Error(`decompressed OTLP body exceeds ${maxBytes} bytes`);
    throw new Error("invalid gzip OTLP body");
  }
}

export async function handleOtlpHttp(req: Request, signal: OtlpSignal): Promise<Response> {
  const format = contentType(req);
  const unauthorized = requireAgentLoopAuth(req);
  if (unauthorized) {
    if (format !== "protobuf") return unauthorized;
    return errorResponse("protobuf", 401, "a valid Bearer token is required", 16, {
      "WWW-Authenticate": "Bearer",
    });
  }
  if (format === null)
    return errorResponse(
      "json",
      415,
      "content-type must be application/json or application/x-protobuf",
    );
  const config = agentLoopApiConfig();
  let bytes: Uint8Array;
  let decoded: JsonObject;
  try {
    bytes = await requestBytes(req, config.otlpMaxBodyBytes);
    decoded =
      format === "protobuf"
        ? decodeOtlpProtobuf(signal, bytes)
        : (object(JSON.parse(Buffer.from(bytes).toString("utf8"))) ?? (() => {
            throw new Error("OTLP JSON body must be an object");
          })());
  } catch (error) {
    return errorResponse(format, 400, error instanceof Error ? error.message : "invalid OTLP body");
  }
  const records = signal === "logs" ? normalizedLogs(decoded) : normalizedTraces(decoded);
  const transport: OtlpTransport =
    format === "json" ? "otlp_http_json" : "otlp_http_protobuf";
  const teamResult = teamMode() ? ingestTeamObservations(records.map(r=>r.canonical), requireTeam(req,{device:true})) : null;
  const stored = teamResult ? {rejected:teamResult.rejected_count,message:teamResult.rejected.map(r=>r.message).join("; ")} : withStore((db) =>
    db.transaction(() =>
      storeExport(
        db,
        records,
        signal,
        transport,
        req.headers.get("content-type") ?? "",
        req.headers.get("content-encoding"),
        bytes.byteLength,
        req.headers.get("x-otel-collector-name"),
      ),
    )(),
  );
  if (format === "protobuf") {
    return new Response(
      Buffer.from(encodeOtlpProtobufResponse(signal, stored.rejected, stored.message)),
      {
        status: 200,
        headers: { "content-type": "application/x-protobuf" },
      },
    );
  }
  const response =
    stored.rejected === 0
      ? {}
      : signal === "logs"
        ? {
            partialSuccess: {
              rejectedLogRecords: String(stored.rejected),
              errorMessage: stored.message,
            },
          }
        : {
            partialSuccess: {
              rejectedSpans: String(stored.rejected),
              errorMessage: stored.message,
            },
          };
  return Response.json(response, { status: 200 });
}
