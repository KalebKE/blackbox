import fs from "node:fs";
import path from "node:path";
import * as yaml from "js-yaml";
import { describe, expect, it } from "vitest";
import valid from "../../../contracts/agent-loop-telemetry/v1/fixtures/batch-valid.json";
import invalid from "../../../contracts/agent-loop-telemetry/v1/fixtures/batch-invalid.json";
import schema from "../../../contracts/agent-loop-telemetry/v1/schema.json";
import {
  AGENT_LOOP_EVENT_NAMES,
  batchEnvelopeSchema,
  observationSchema,
} from "@/lib/agent-loop/contract";

describe("Agent Loop Telemetry Contract v1", () => {
  it("accepts the canonical lifecycle and preserves additive fields", () => {
    expect(valid.observations.map((observation) => observation.event_name)).toEqual(
      AGENT_LOOP_EVENT_NAMES,
    );
    for (const raw of valid.observations) expect(observationSchema.parse(raw)).toMatchObject(raw);

    const admitted = observationSchema.parse(valid.observations[0]);
    expect(admitted.loop.pipeline).toBe("default");
    expect(admitted.payload.unknown_future_field).toEqual({ must: "survive" });
    expect(valid.observations[5].payload.costs?.billing_mode).toBe("mixed");
  });

  it("rejects a non-UTC run event without a nonempty run id", () => {
    const result = observationSchema.safeParse(invalid.observations[0]);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.issues.map((issue) => issue.path.join("."))).toEqual(
      expect.arrayContaining(["occurred_at", "run_id"]),
    );
  });

  it("enforces the approved batch maximum of 500", () => {
    const observation = valid.observations[0];
    expect(
      batchEnvelopeSchema.safeParse({ schema_version: "1.0", observations: Array(500).fill(observation) })
        .success,
    ).toBe(true);
    expect(
      batchEnvelopeSchema.safeParse({ schema_version: "1.0", observations: Array(501).fill(observation) })
        .success,
    ).toBe(false);
  });

  it("keeps JSON Schema, OpenAPI, and runtime constants aligned", () => {
    expect(schema.properties.schema_version.const).toBe("1.0");
    expect(schema.properties.event_name.enum).toEqual(AGENT_LOOP_EVENT_NAMES);
    expect(schema.$defs.arm.required).toEqual(["arm_id", "model"]);
    expect(schema.$defs.costs.properties.billing_mode.enum).toContain("mixed");

    const openapi = yaml.load(
      fs.readFileSync(
        path.join(process.cwd(), "contracts/agent-loop-telemetry/v1/openapi.yaml"),
        "utf8",
      ),
    ) as {
      paths: Record<string, unknown>;
      components: { schemas: { ObservationBatch: { properties: { observations: { maxItems: number } } } } };
    };
    expect(openapi.paths).toHaveProperty("/api/v1/observations/batch");
    expect(openapi.paths).toHaveProperty("/api/v1/evidence/arms");
    expect(openapi.paths).toHaveProperty("/api/v1/observations/schema");
    expect(openapi.paths).toHaveProperty("/v1/logs");
    expect(openapi.paths).toHaveProperty("/v1/traces");
    expect(openapi.components.schemas.ObservationBatch.properties.observations.maxItems).toBe(500);
  });
});
