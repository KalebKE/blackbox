import { teamMode } from "@/lib/team/config";
import { teamObservationHttp } from "@/lib/team/observations";
import { NextResponse } from "next/server";
import { requireAgentLoopAuth } from "@/lib/agent-loop/http-auth";
import { ingestAgentLoopBatch } from "@/lib/agent-loop/ingest";

export async function POST(req: Request): Promise<NextResponse> {
  if (teamMode()) return await teamObservationHttp(req) as NextResponse;
  const unauthorized = requireAgentLoopAuth(req);
  if (unauthorized) return unauthorized;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json(
      {
        schema_version: "1.0",
        accepted: 0,
        duplicates: 0,
        rejected: [
          { event_id: null, code: "invalid_json", message: "invalid JSON body" },
        ],
        rejected_count: 1,
      },
      { status: 400 },
    );
  }

  const suppliedVersion =
    typeof body === "object" && body !== null
      ? (body as Record<string, unknown>).schema_version
      : null;
  if (typeof suppliedVersion === "string" && suppliedVersion.split(".")[0] !== "1") {
    return NextResponse.json(
      {
        schema_version: "1.0",
        accepted: 0,
        duplicates: 0,
        rejected: [
          {
            event_id: null,
            code: "unsupported_schema_version",
            message: `unsupported schema major: ${suppliedVersion}`,
          },
        ],
        rejected_count: 1,
      },
      { status: 422 },
    );
  }

  const result = ingestAgentLoopBatch(body);
  if ("errors" in result) return NextResponse.json(result, { status: 400 });
  return NextResponse.json(result, { status: 202 });
}
