import crypto from "node:crypto";
import { NextResponse } from "next/server";
import schema from "../../../../../../contracts/agent-loop-telemetry/v1/schema.json";
import {
  AGENT_LOOP_EVENT_NAMES,
  AGENT_LOOP_SCHEMA_VERSION,
} from "@/lib/agent-loop/contract";
import { requireAgentLoopAuth } from "@/lib/agent-loop/http-auth";

export async function GET(req: Request): Promise<NextResponse> {
  const unauthorized = requireAgentLoopAuth(req);
  if (unauthorized) return unauthorized;
  const document = {
    schema_version: AGENT_LOOP_SCHEMA_VERSION,
    contract: "agent-loop-telemetry",
    batch_max_items: 500,
    event_names: AGENT_LOOP_EVENT_NAMES,
    schema,
  };
  const currentEtag = `"${crypto
    .createHash("sha256")
    .update(JSON.stringify(document))
    .digest("base64url")}"`;
  if (req.headers.get("if-none-match")?.replace(/^W\//, "") === currentEtag) {
    return new NextResponse(null, {
      status: 304,
      headers: { ETag: currentEtag, "Cache-Control": "public, max-age=3600" },
    });
  }
  return NextResponse.json(document, {
    status: 200,
    headers: { ETag: currentEtag, "Cache-Control": "public, max-age=3600" },
  });
}
