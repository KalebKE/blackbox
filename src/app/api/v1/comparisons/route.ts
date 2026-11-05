import { NextResponse } from "next/server";
import { GET as deliveries } from "../deliveries/route";

export async function GET(req: Request): Promise<NextResponse> {
  const response = await deliveries(req);
  if (!response.ok) return response;
  const { schema_version, configuration, basis, comparisons, coverage } = await response.json();
  return NextResponse.json({ schema_version, configuration, basis, comparisons, coverage }, { headers: { "Cache-Control": "no-store" } });
}
