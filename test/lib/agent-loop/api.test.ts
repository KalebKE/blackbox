import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import valid from "../../../contracts/agent-loop-telemetry/v1/fixtures/batch-valid.json";
import { tmpDir } from "../../helpers/tmp";
import { POST as ingest } from "@/app/api/v1/observations/batch/route";
import { GET as evidence } from "@/app/api/v1/evidence/arms/route";
import { GET as schema } from "@/app/api/v1/observations/schema/route";
import { clearConfigCache } from "@/lib/config";

let tmp: { dir: string; cleanup: () => void };
let oldDb: string | undefined;
let oldToken: string | undefined;
let oldBypass: string | undefined;

function authHeaders(extra: HeadersInit = {}): Headers {
  const headers = new Headers(extra);
  headers.set("authorization", "Bearer test-secret");
  return headers;
}

beforeEach(() => {
  tmp = tmpDir("agent-loop-api");
  oldDb = process.env.BLACKBOX_STORE_DB;
  oldToken = process.env.BLACKBOX_AGENT_LOOP_TOKEN;
  oldBypass = process.env.BLACKBOX_AGENT_LOOP_ALLOW_LOOPBACK;
  process.env.BLACKBOX_STORE_DB = path.join(tmp.dir, "store.db");
  process.env.BLACKBOX_AGENT_LOOP_TOKEN = "test-secret";
  delete process.env.BLACKBOX_AGENT_LOOP_ALLOW_LOOPBACK;
  clearConfigCache();
});

afterEach(() => {
  if (oldDb === undefined) delete process.env.BLACKBOX_STORE_DB;
  else process.env.BLACKBOX_STORE_DB = oldDb;
  if (oldToken === undefined) delete process.env.BLACKBOX_AGENT_LOOP_TOKEN;
  else process.env.BLACKBOX_AGENT_LOOP_TOKEN = oldToken;
  if (oldBypass === undefined) delete process.env.BLACKBOX_AGENT_LOOP_ALLOW_LOOPBACK;
  else process.env.BLACKBOX_AGENT_LOOP_ALLOW_LOOPBACK = oldBypass;
  clearConfigCache();
  tmp.cleanup();
});

describe("Agent Loop Telemetry HTTP API", () => {
  it("requires Bearer auth by default, even on loopback", async () => {
    const response = await schema(new Request("http://localhost:4002/api/v1/observations/schema"));
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe("Bearer");
  });

  it("returns 202 for a valid or partially rejected batch", async () => {
    const response = await ingest(
      new Request("https://blackbox.example/api/v1/observations/batch", {
        method: "POST",
        headers: authHeaders({ "content-type": "application/json" }),
        body: JSON.stringify(valid),
      }),
    );
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({
      schema_version: "1.0",
      accepted: 7,
      duplicates: 0,
      rejected: [],
      rejected_count: 0,
    });

    const replay = await ingest(
      new Request("https://blackbox.example/api/v1/observations/batch", {
        method: "POST",
        headers: authHeaders({ "content-type": "application/json" }),
        body: JSON.stringify(valid),
      }),
    );
    expect(replay.status).toBe(202);
    expect(await replay.json()).toMatchObject({ accepted: 0, duplicates: 7 });
  });

  it("distinguishes malformed input from an unsupported schema major", async () => {
    const malformed = await ingest(
      new Request("https://blackbox.example/api/v1/observations/batch", {
        method: "POST",
        headers: authHeaders({ "content-type": "application/json" }),
        body: "{",
      }),
    );
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({
      rejected_count: 1,
      rejected: [{ code: "invalid_json" }],
    });

    const badEnvelope = await ingest(
      new Request("https://blackbox.example/api/v1/observations/batch", {
        method: "POST",
        headers: authHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ schema_version: "1.0", observations: [] }),
      }),
    );
    expect(badEnvelope.status).toBe(400);

    const unsupported = await ingest(
      new Request("https://blackbox.example/api/v1/observations/batch", {
        method: "POST",
        headers: authHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ schema_version: "2.0", observations: [] }),
      }),
    );
    expect(unsupported.status).toBe(422);
    expect(await unsupported.json()).toMatchObject({
      rejected: [{ code: "unsupported_schema_version" }],
    });
  });

  it("serves contract discovery and stable conditional evidence reads", async () => {
    const schemaResponse = await schema(
      new Request("https://blackbox.example/api/v1/observations/schema", {
        headers: authHeaders(),
      }),
    );
    expect(schemaResponse.status).toBe(200);
    expect(schemaResponse.headers.get("etag")).toBeTruthy();
    expect(await schemaResponse.json()).toMatchObject({
      schema_version: "1.0",
      batch_max_items: 500,
    });

    await ingest(
      new Request("https://blackbox.example/api/v1/observations/batch", {
        method: "POST",
        headers: authHeaders({ "content-type": "application/json" }),
        body: JSON.stringify(valid),
      }),
    );
    const first = await evidence(
      new Request("https://blackbox.example/api/v1/evidence/arms?window=all", {
        headers: authHeaders(),
      }),
    );
    expect(first.status).toBe(200);
    const tag = first.headers.get("etag");
    expect(tag).toBeTruthy();
    expect(await first.json()).toMatchObject({ schema_version: "1.0" });

    const conditional = await evidence(
      new Request("https://blackbox.example/api/v1/evidence/arms?window=all", {
        headers: authHeaders({ "if-none-match": tag as string }),
      }),
    );
    expect(conditional.status).toBe(304);
  });
});
