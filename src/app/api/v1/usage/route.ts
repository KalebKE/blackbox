import { NextResponse } from "next/server";
import { pushUsage } from "@/lib/push";

export async function POST(req: Request): Promise<NextResponse> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ errors: { _: "invalid JSON body" } }, { status: 400 });
  }
  const result = pushUsage(body);
  if ("errors" in result) return NextResponse.json(result, { status: 422 });
  return NextResponse.json({ status: result.ok }, { status: 200 });
}
