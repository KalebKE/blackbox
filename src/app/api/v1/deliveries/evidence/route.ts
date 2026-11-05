import { teamMode } from "@/lib/team/config";
import { requireTeam, permittedRepos } from "@/lib/team/auth";
import { verificationSchema } from "@/lib/deliveries/types";
import { readBody } from "@/lib/deliveries/http";
import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { deliveryConfig } from "@/lib/deliveries/config";
import { recordVerification } from "@/lib/deliveries/ledger";

/** The verifier has a separate credential. Normal telemetry cannot attest its own cleanliness. */
export async function POST(req: Request): Promise<NextResponse> {
  if (teamMode()) {
    try {
      const p = requireTeam(req, { write: true });
      if (!p.verifier && p.role !== "admin")
        return NextResponse.json(
          { error: "Trusted verifier credential required" },
          { status: 403 },
        );
      const v = verificationSchema.parse(
        JSON.parse(await readBody(req, 65536)),
      );
      if (
        !permittedRepos(p).some((r) =>
          v.delivery_id.startsWith(`github:${r.id}:`),
        )
      )
        return NextResponse.json(
          { error: "Repository is not permitted" },
          { status: 403 },
        );
      return NextResponse.json(
        { evidence: recordVerification(v) },
        { status: 202 },
      );
    } catch {
      return NextResponse.json(
        { error: "Invalid verification evidence or credential" },
        { status: 400 },
      );
    }
  }
  const expected = deliveryConfig().verifier_token;
  const authorization = req.headers.get("authorization");
  const supplied = authorization?.startsWith("Bearer ")
    ? authorization.slice(7)
    : null;
  if (
    !expected ||
    !supplied ||
    Buffer.byteLength(expected) !== Buffer.byteLength(supplied) ||
    !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(supplied))
  )
    return NextResponse.json(
      { error: "trusted verifier credential required" },
      { status: 401 },
    );
  try {
    return NextResponse.json(
      { evidence: recordVerification(await req.json()) },
      { status: 202 },
    );
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "invalid evidence" },
      { status: 400 },
    );
  }
}
