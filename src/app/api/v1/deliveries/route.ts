import { teamMode } from "@/lib/team/config";
import { requireTeam } from "@/lib/team/auth";
import { NextResponse } from "next/server";
import crypto from "node:crypto";
import { z } from "zod";
import { requireAgentLoopAuth } from "@/lib/agent-loop/http-auth";
import { deliveryDashboard } from "@/lib/deliveries/economics";
import { addLink, setGroup } from "@/lib/deliveries/ledger";
import { correctAssessment, queueAssessment } from "@/lib/deliveries/assessor";
import { groupSchema, linkSchema } from "@/lib/deliveries/types";
import { deliveryConfig } from "@/lib/deliveries/config";

const query = z.object({
  basis: z.enum(["charged_usd", "marginal_usd", "api_equivalent_usd"]).default("charged_usd"),
  repo: z.string().optional(), configuration: z.string().optional(),
});
export async function GET(req: Request): Promise<NextResponse> {
  const unauthorized = requireAgentLoopAuth(req); if (unauthorized) return unauthorized;
  const params = query.safeParse(Object.fromEntries(new URL(req.url).searchParams));
  if (!params.success) return NextResponse.json({ error: "invalid filters" }, { status: 400 });
  return NextResponse.json(deliveryDashboard(params.data), { headers: { "Cache-Control": "no-store" } });
}
const command = z.discriminatedUnion("action", [
  z.object({ action: z.literal("link"), link: linkSchema }),
  z.object({ action: z.literal("group"), group: groupSchema }),
  z.object({ action: z.literal("assess"), group_id: z.string(), force: z.boolean().default(false) }),
  z.object({ action: z.literal("correct"), assessment_id: z.string(), assessment: z.unknown(), reason: z.string().min(1) }),
]);
export async function POST(req: Request): Promise<NextResponse> {
  const expected = deliveryConfig().admin_token, header = req.headers.get("authorization");
  const supplied = header?.startsWith("Bearer ") ? header.slice(7) : null;
  if (teamMode()) { try { requireTeam(req,{admin:true,write:true}); } catch { return NextResponse.json({error:"Administrator access required"},{status:403}); } }
  if (!teamMode() && (!expected || !supplied || Buffer.byteLength(expected) !== Buffer.byteLength(supplied) ||
      !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(supplied))))
    return NextResponse.json({ error: "delivery administrator credential required" }, { status: 401 });
  try {
    const p = command.parse(await req.json());
    if (p.action === "link") return NextResponse.json({ link: addLink(p.link) });
    if (p.action === "group") { setGroup(p.group); return NextResponse.json({ group_id: p.group.group_id }); }
    if (p.action === "assess") return NextResponse.json({ queued: queueAssessment(p.group_id, { force: p.force }) }, { status: 202 });
    return NextResponse.json({ assessment_id: correctAssessment(p.assessment_id, p.assessment, p.reason) });
  } catch (e) { return NextResponse.json({ error: e instanceof Error ? e.message : "invalid command" }, { status: 400 }); }
}
