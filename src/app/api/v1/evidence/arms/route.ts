import crypto from "node:crypto";
import { NextResponse } from "next/server";
import {
  agentLoopEvidenceSnapshot,
  type EvidenceFilters,
} from "@/lib/agent-loop/evidence";
import { requireAgentLoopAuth } from "@/lib/agent-loop/http-auth";

function optional(search: URLSearchParams, name: string): string | null {
  const value = search.get(name)?.trim();
  return value ? value : null;
}

function etag(value: unknown): string {
  return `"${crypto.createHash("sha256").update(JSON.stringify(value)).digest("base64url")}"`;
}

function matchesEtag(header: string | null, current: string): boolean {
  return (header ?? "")
    .split(",")
    .map((candidate) => candidate.trim().replace(/^W\//, ""))
    .some((candidate) => candidate === "*" || candidate === current);
}

export async function GET(req: Request): Promise<NextResponse> {
  const unauthorized = requireAgentLoopAuth(req);
  if (unauthorized) return unauthorized;

  const search = new URL(req.url).searchParams;
  const requestedWindow = search.get("window") ?? "30";
  const window = requestedWindow === "all" ? "all" : Number(requestedWindow);
  if (window !== "all" && (!Number.isInteger(window) || window < 1)) {
    return NextResponse.json(
      {
        schema_version: "1.0",
        errors: [{ path: "window", message: "must be 'all' or a positive integer" }],
      },
      { status: 422 },
    );
  }

  const filters: EvidenceFilters = {
    window,
    repo: optional(search, "repo"),
    task_type: optional(search, "task_type"),
    loop: optional(search, "loop"),
    stage: optional(search, "stage"),
    provider: optional(search, "provider"),
    model: optional(search, "model"),
    runtime: optional(search, "runtime"),
    transport: optional(search, "transport"),
  };
  const snapshot = agentLoopEvidenceSnapshot(filters);
  // generated_at describes this serialization, not a change in evidence.
  // Excluding it keeps conditional reads stable until facts/filters change.
  const currentEtag = etag({ ...snapshot, generated_at: null });
  const headers = { ETag: currentEtag, "Cache-Control": "no-cache" };
  if (matchesEtag(req.headers.get("if-none-match"), currentEtag)) {
    return new NextResponse(null, { status: 304, headers });
  }
  return NextResponse.json(snapshot, { status: 200, headers });
}
