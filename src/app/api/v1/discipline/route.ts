import { NextResponse } from "next/server";
import {
  coverageMatrix,
  editsRows,
  outcomeRows,
  reasoningByEffort,
  thinkingPoints,
  type DisciplineWindow,
} from "@/lib/discipline";
import { startBackgroundScan } from "@/lib/ingest";

/** The full model-discipline structure as JSON (design/tooling feed). */
export async function GET(req: Request): Promise<NextResponse> {
  const url = new URL(req.url);
  const raw = url.searchParams.get("window") ?? "30";
  const window: DisciplineWindow = raw === "all" ? "all" : Math.max(parseInt(raw, 10) || 30, 1);

  startBackgroundScan();

  return NextResponse.json({
    window,
    reasoning_by_effort: reasoningByEffort(window),
    thinking_points: thinkingPoints(window),
    edits_rows: editsRows(window),
    outcome_rows: outcomeRows(typeof window === "number" ? window : 3650),
    coverage_matrix: coverageMatrix(),
  });
}
