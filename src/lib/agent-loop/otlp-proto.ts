import protobuf from "protobufjs";

// Minimal wire-compatible subset of the stable OTLP Logs/Traces protobufs.
// Unknown fields are intentionally ignored by protobufjs, so newer collectors
// remain compatible without pulling a full generated OpenTelemetry SDK into
// the dashboard process.
const PROTO = String.raw`
syntax = "proto3";
package blackbox.otlp;

message AnyValue {
  oneof value {
    string string_value = 1;
    bool bool_value = 2;
    int64 int_value = 3;
    double double_value = 4;
    ArrayValue array_value = 5;
    KeyValueList kvlist_value = 6;
    bytes bytes_value = 7;
  }
}
message ArrayValue { repeated AnyValue values = 1; }
message KeyValueList { repeated KeyValue values = 1; }
message KeyValue { string key = 1; AnyValue value = 2; }
message Resource { repeated KeyValue attributes = 1; uint32 dropped_attributes_count = 2; }
message InstrumentationScope {
  string name = 1;
  string version = 2;
  repeated KeyValue attributes = 3;
  uint32 dropped_attributes_count = 4;
}

message LogRecord {
  fixed64 time_unix_nano = 1;
  int32 severity_number = 2;
  string severity_text = 3;
  AnyValue body = 5;
  repeated KeyValue attributes = 6;
  uint32 dropped_attributes_count = 7;
  fixed32 flags = 8;
  bytes trace_id = 9;
  bytes span_id = 10;
  fixed64 observed_time_unix_nano = 11;
  string event_name = 12;
}
message ScopeLogs { InstrumentationScope scope = 1; repeated LogRecord log_records = 2; string schema_url = 3; }
message ResourceLogs { Resource resource = 1; repeated ScopeLogs scope_logs = 2; string schema_url = 3; }
message ExportLogsServiceRequest { repeated ResourceLogs resource_logs = 1; }
message ExportLogsPartialSuccess { int64 rejected_log_records = 1; string error_message = 2; }
message ExportLogsServiceResponse { ExportLogsPartialSuccess partial_success = 1; }

message Status { int32 code = 1; string message = 2; repeated bytes details = 3; }
message SpanStatus { string message = 2; int32 code = 3; }
message Span {
  bytes trace_id = 1;
  bytes span_id = 2;
  string trace_state = 3;
  bytes parent_span_id = 4;
  string name = 5;
  int32 kind = 6;
  fixed64 start_time_unix_nano = 7;
  fixed64 end_time_unix_nano = 8;
  repeated KeyValue attributes = 9;
  uint32 dropped_attributes_count = 10;
  fixed32 flags = 16;
  SpanStatus status = 15;
}
message ScopeSpans { InstrumentationScope scope = 1; repeated Span spans = 2; string schema_url = 3; }
message ResourceSpans { Resource resource = 1; repeated ScopeSpans scope_spans = 2; string schema_url = 3; }
message ExportTraceServiceRequest { repeated ResourceSpans resource_spans = 1; }
message ExportTracePartialSuccess { int64 rejected_spans = 1; string error_message = 2; }
message ExportTraceServiceResponse { ExportTracePartialSuccess partial_success = 1; }
`;

const root = protobuf.parse(PROTO, { keepCase: false }).root;

function type(name: string): protobuf.Type {
  return root.lookupType(`blackbox.otlp.${name}`);
}

export const otlpProto = {
  logsRequest: type("ExportLogsServiceRequest"),
  logsResponse: type("ExportLogsServiceResponse"),
  tracesRequest: type("ExportTraceServiceRequest"),
  tracesResponse: type("ExportTraceServiceResponse"),
  status: type("Status"),
};

export function decodeOtlpProtobuf(
  signal: "logs" | "traces",
  bytes: Uint8Array,
): Record<string, unknown> {
  const message = (signal === "logs" ? otlpProto.logsRequest : otlpProto.tracesRequest).decode(
    bytes,
  );
  return (signal === "logs" ? otlpProto.logsRequest : otlpProto.tracesRequest).toObject(
    message,
    {
      longs: String,
      bytes: Buffer,
      defaults: false,
      arrays: true,
      objects: true,
    },
  ) as Record<string, unknown>;
}

export function encodeOtlpProtobufResponse(
  signal: "logs" | "traces",
  rejected: number,
  errorMessage: string,
): Uint8Array {
  const response = signal === "logs" ? otlpProto.logsResponse : otlpProto.tracesResponse;
  if (rejected === 0) return response.encode(response.create({})).finish();
  const partial =
    signal === "logs"
      ? { partialSuccess: { rejectedLogRecords: rejected, errorMessage } }
      : { partialSuccess: { rejectedSpans: rejected, errorMessage } };
  return response.encode(response.create(partial)).finish();
}

export function encodeOtlpProtobufError(message: string, code = 3): Uint8Array {
  return otlpProto.status.encode(otlpProto.status.create({ code, message })).finish();
}
