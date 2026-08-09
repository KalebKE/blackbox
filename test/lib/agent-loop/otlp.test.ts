import { gzipSync } from "node:zlib";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import valid from "../../../contracts/agent-loop-telemetry/v1/fixtures/batch-valid.json";
import opaqueIdentities from "../../../contracts/agent-loop-telemetry/v1/fixtures/otlp-opaque-identities.json";
import { POST as postLogs } from "@/app/v1/logs/route";
import { POST as postTraces } from "@/app/v1/traces/route";
import { clearConfigCache } from "@/lib/config";
import { deleteExpiredOtlpTraces } from "@/lib/agent-loop/otlp";
import { otlpProto } from "@/lib/agent-loop/otlp-proto";
import { withStore } from "@/lib/store";
import { tmpDir } from "../../helpers/tmp";

let tmp: { dir: string; cleanup: () => void };
let oldDb: string | undefined;
let oldToken: string | undefined;
let oldBypass: string | undefined;
let oldMax: string | undefined;

function any(value: unknown): Record<string, unknown> {
  if (typeof value === "string") return { stringValue: value };
  if (typeof value === "boolean") return { boolValue: value };
  if (typeof value === "number")
    return Number.isInteger(value) ? { intValue: value } : { doubleValue: value };
  if (Array.isArray(value)) return { arrayValue: { values: value.map(any) } };
  if (typeof value === "object" && value !== null) {
    return {
      kvlistValue: {
        values: Object.entries(value).map(([key, item]) => ({ key, value: any(item) })),
      },
    };
  }
  return { stringValue: String(value) };
}

function kv(key: string, value: unknown): Record<string, unknown> {
  return { key, value: any(value) };
}

function logsRequest(logRecords: unknown[], attrs: unknown[] = []): Record<string, unknown> {
  return {
    resourceLogs: [
      {
        resource: { attributes: attrs },
        scopeLogs: [{ scope: { name: "skeleton-crew", version: "1.0" }, logRecords }],
      },
    ],
  };
}

function request(body: BodyInit, contentType: string, extra: HeadersInit = {}): Request {
  return new Request("https://blackbox.example/v1/logs", {
    method: "POST",
    headers: {
      authorization: "Bearer test-secret",
      "content-type": contentType,
      ...Object.fromEntries(new Headers(extra)),
    },
    body,
  });
}

beforeEach(() => {
  tmp = tmpDir("agent-loop-otlp");
  oldDb = process.env.BLACKBOX_STORE_DB;
  oldToken = process.env.BLACKBOX_AGENT_LOOP_TOKEN;
  oldBypass = process.env.BLACKBOX_AGENT_LOOP_ALLOW_LOOPBACK;
  oldMax = process.env.BLACKBOX_OTLP_MAX_BODY_BYTES;
  process.env.BLACKBOX_STORE_DB = path.join(tmp.dir, "store.db");
  process.env.BLACKBOX_AGENT_LOOP_TOKEN = "test-secret";
  delete process.env.BLACKBOX_AGENT_LOOP_ALLOW_LOOPBACK;
  delete process.env.BLACKBOX_OTLP_MAX_BODY_BYTES;
  clearConfigCache();
});

afterEach(() => {
  if (oldDb === undefined) delete process.env.BLACKBOX_STORE_DB;
  else process.env.BLACKBOX_STORE_DB = oldDb;
  if (oldToken === undefined) delete process.env.BLACKBOX_AGENT_LOOP_TOKEN;
  else process.env.BLACKBOX_AGENT_LOOP_TOKEN = oldToken;
  if (oldBypass === undefined) delete process.env.BLACKBOX_AGENT_LOOP_ALLOW_LOOPBACK;
  else process.env.BLACKBOX_AGENT_LOOP_ALLOW_LOOPBACK = oldBypass;
  if (oldMax === undefined) delete process.env.BLACKBOX_OTLP_MAX_BODY_BYTES;
  else process.env.BLACKBOX_OTLP_MAX_BODY_BYTES = oldMax;
  clearConfigCache();
  tmp.cleanup();
});

describe("OTLP/HTTP Agent Loop receiver", () => {
  it("authenticates and ingests canonical JSON logs with partial success", async () => {
    const invalid = structuredClone(valid.observations[5]);
    invalid.event_id = "evt-invalid-boolean";
    (invalid.payload as Record<string, unknown>).success = "true";
    const unsupported = structuredClone(valid.observations[0]);
    unsupported.schema_version = "2.0";
    unsupported.event_id = "evt-unsupported-v2";
    const body = logsRequest(
      [
        { timeUnixNano: "1770000000000000000", body: any(valid.observations[0]) },
        { body: any({ event_name: "database.query", statement: "select 1" }) },
        { body: any(invalid) },
        { body: any(unsupported) },
      ],
      [
        kv("service.name", "skeleton-crew"),
        kv("crew.semconv.version", "1.42.0"),
        kv("crew.telemetry.gateway.name", "local-otelcol"),
        kv("crew.telemetry.gateway.version", "0.135.0"),
        kv("crew.telemetry.gateway.instance", "dev-1"),
        kv("crew.telemetry.replay.cursor", "991"),
        kv("crew.telemetry.replay.lag_events", 11),
        kv("crew.telemetry.outbox.pending", 11),
        kv("crew.telemetry.quarantine.pending", 11),
        kv("gen_ai.provider.name", "moonshot"),
        kv("gen_ai.request.model", "kimi-k2.5"),
        kv("crew.runtime.name", "claude-code"),
      ],
    );
    const unauthorized = await postLogs(
      new Request("http://localhost:4002/v1/logs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    expect(unauthorized.status).toBe(401);

    const response = await postLogs(request(JSON.stringify(body), "application/json"));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      partialSuccess: { rejectedLogRecords: "2" },
    });

    withStore((db) => {
      expect(
        (db.prepare("SELECT COUNT(*) AS n FROM agent_loop_observations").get() as { n: number }).n,
      ).toBe(1);
      expect(
        db
          .prepare(
            `SELECT records, receipts, provider, model, runtime, semconv_version,
                    replay_lag_events, outbox_pending, quarantine_pending
             FROM agent_loop_transport_health`,
          )
          .get(),
      ).toMatchObject({
        records: 4,
        receipts: 1,
        provider: "moonshot",
        model: "kimi-k2.5",
        runtime: "claude-code",
        semconv_version: "1.42.0",
        replay_lag_events: 11,
        outbox_pending: 11,
        quarantine_pending: 11,
      });
      expect(
        (db.prepare("SELECT COUNT(*) AS n FROM agent_loop_quarantine").get() as { n: number }).n,
      ).toBe(2);
      expect(
        (db
          .prepare(
            `SELECT COUNT(*) AS n FROM agent_loop_quarantine
             WHERE code = 'unsupported_schema_version'`,
          )
          .get() as { n: number }).n,
      ).toBe(1);
      const statuses = db
        .prepare("SELECT status FROM agent_loop_transport_records ORDER BY record_index")
        .all() as { status: string }[];
      expect(statuses.map((row) => row.status)).toEqual([
        "accepted",
        "opaque",
        "quarantined",
        "quarantined",
      ]);
    });

    const replay = await postLogs(request(JSON.stringify(body), "application/json"));
    expect(replay.status).toBe(200);
    withStore((db) => {
      expect(
        db.prepare("SELECT receipts, records FROM agent_loop_transport_health").get(),
      ).toEqual({ receipts: 2, records: 8 });
    });
  });

  it("accepts protobuf and gzip, returns protobuf partial-success, and converges replays", async () => {
    const unsupported = structuredClone(valid.observations[0]);
    unsupported.schema_version = "2.0";
    unsupported.event_id = "evt-protobuf-v2";
    const body = logsRequest(
      [{ body: any(valid.observations[0]) }, { body: any(unsupported) }],
      [
        kv("gen_ai.provider.name", "zhipu"),
        kv("gen_ai.request.model", "glm-5"),
        kv("crew.runtime.name", "future-litellm-runtime"),
      ],
    );
    const encoded = otlpProto.logsRequest
      .encode(otlpProto.logsRequest.create(body))
      .finish();
    const unauthorized = await postLogs(
      new Request("https://blackbox.example/v1/logs", {
        method: "POST",
        headers: { "content-type": "application/x-protobuf" },
        body: Buffer.from(encoded),
      }),
    );
    expect(unauthorized.status).toBe(401);
    expect(
      otlpProto.status.toObject(
        otlpProto.status.decode(new Uint8Array(await unauthorized.arrayBuffer())),
      ),
    ).toMatchObject({ code: 16 });
    const response = await postLogs(
      request(gzipSync(encoded), "application/x-protobuf", { "content-encoding": "gzip" }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/x-protobuf");
    expect(
      otlpProto.logsResponse.toObject(
        otlpProto.logsResponse.decode(new Uint8Array(await response.arrayBuffer())),
        { longs: Number },
      ),
    ).toMatchObject({ partialSuccess: { rejectedLogRecords: 1 } });

    const duplicate = await postLogs(
      request(Buffer.from(encoded), "application/x-protobuf"),
    );
    expect(duplicate.status).toBe(200);
    withStore((db) => {
      expect(
        (db.prepare("SELECT COUNT(*) AS n FROM agent_loop_observations").get() as { n: number }).n,
      ).toBe(1);
      expect(
        (db
          .prepare("SELECT SUM(duplicates) AS n FROM agent_loop_transport_receipts")
          .get() as { n: number }).n,
      ).toBe(1);
    });
  });

  it("accepts opaque traces and purges only trace-class raw rows after seven days", async () => {
    const traceBody = {
      resourceSpans: [
        {
          resource: {
            attributes: [
              kv("service.name", "future-agent"),
              kv("gen_ai.provider.name", "future-litellm-provider"),
              kv("gen_ai.request.model", "future/model-v9"),
              kv("crew.runtime.name", "deepseek-runtime"),
            ],
          },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: "00112233445566778899aabbccddeeff",
                  spanId: "0011223344556677",
                  name: "agent run",
                  startTimeUnixNano: "1770000000000000000",
                },
              ],
            },
          ],
        },
      ],
    };
    const response = await postTraces(
      new Request("https://blackbox.example/v1/traces", {
        method: "POST",
        headers: {
          authorization: "Bearer test-secret",
          "content-type": "application/json",
        },
        body: JSON.stringify(traceBody),
      }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({});
    expect(
      (
        await postLogs(
          request(
            JSON.stringify(logsRequest([{ body: any(valid.observations[0]) }])),
            "application/json",
          ),
        )
      ).status,
    ).toBe(200);

    withStore((db) => {
      db.prepare(
        `INSERT INTO agent_loop_transport_receipts
          (receipt_id,signal,transport,content_type,received_at,records_received)
         VALUES ('old-trace','traces','otlp_http_json','application/json',?,1)`,
      ).run("2026-01-01T00:00:00.000Z");
      db.prepare(
        `INSERT INTO agent_loop_transport_records
          (receipt_id,record_index,signal,transport,status,attributes_json)
         VALUES ('old-trace',0,'traces','otlp_http_json','opaque','{}')`,
      ).run();
      expect(deleteExpiredOtlpTraces(db, new Date("2026-01-09T00:00:01.000Z"))).toEqual({
        records: 1,
        receipts: 1,
      });
      expect(
        (db.prepare("SELECT COUNT(*) AS n FROM agent_loop_transport_records").get() as { n: number })
          .n,
      ).toBe(2);
      expect(
        (db.prepare("SELECT COUNT(*) AS n FROM agent_loop_observations").get() as { n: number }).n,
      ).toBe(1);
      expect(() =>
        db.prepare("DELETE FROM agent_loop_transport_records WHERE signal = 'logs'").run(),
      ).toThrow("non-trace transport records are immutable");
    });
  });

  it("retains provider, model, and runtime as exact opaque values without allowlists", async () => {
    const response = await postLogs(
      request(JSON.stringify(opaqueIdentities), "application/json"),
    );
    expect(response.status).toBe(200);
    withStore((db) => {
      const identities = db
        .prepare(
          `SELECT provider, model, runtime FROM agent_loop_transport_records
           ORDER BY record_index`,
        )
        .all();
      expect(identities).toEqual([
        { provider: "moonshot", model: "kimi", runtime: "claude-code" },
        { provider: "zhipu", model: "glm", runtime: "codex" },
        { provider: "deepseek", model: "deepseek", runtime: "opencode" },
        {
          provider: "future-litellm-provider",
          model: "future/model-v9",
          runtime: "future-runtime",
        },
      ]);
    });
  });

  it("rejects malformed, unsupported, and oversized bodies without writing receipts", async () => {
    const malformed = await postLogs(request("{", "application/json"));
    expect(malformed.status).toBe(400);
    const unsupported = await postLogs(request("{}", "text/plain"));
    expect(unsupported.status).toBe(415);
    const malformedProtobuf = await postLogs(
      request(Buffer.from([0xff]), "application/x-protobuf"),
    );
    expect(malformedProtobuf.status).toBe(400);
    expect(malformedProtobuf.headers.get("content-type")).toBe("application/x-protobuf");
    process.env.BLACKBOX_OTLP_MAX_BODY_BYTES = "16";
    clearConfigCache();
    const oversized = await postLogs(request(JSON.stringify(logsRequest([])), "application/json"));
    expect(oversized.status).toBe(400);
    process.env.BLACKBOX_OTLP_MAX_BODY_BYTES = "128";
    clearConfigCache();
    const compressedBomb = gzipSync(
      JSON.stringify({ resourceLogs: [], padding: "a".repeat(2_000) }),
    );
    expect(compressedBomb.byteLength).toBeLessThan(128);
    const expanded = await postLogs(
      request(compressedBomb, "application/json", { "content-encoding": "gzip" }),
    );
    expect(expanded.status).toBe(400);
    withStore((db) => {
      expect(
        (db.prepare("SELECT COUNT(*) AS n FROM agent_loop_transport_receipts").get() as { n: number })
          .n,
      ).toBe(0);
    });
  });
});
