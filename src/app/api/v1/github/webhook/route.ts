import { NextResponse } from "next/server";
import { deliveryConfig } from "@/lib/deliveries/config";
import { ingestWebhook, signatureValid } from "@/lib/deliveries/github";
import { readBody } from "@/lib/deliveries/http";

export async function POST(req: Request): Promise<NextResponse> {
  const cfg = deliveryConfig();
  if (!cfg.webhook_secret) return NextResponse.json({ error: "webhook is not configured" }, { status: 503 });
  let body: string;
  try { body = await readBody(req, 25 * 1024 * 1024); }
  catch { return NextResponse.json({ error: "payload too large or unreadable" }, { status: 413 }); }
  if (!signatureValid(body, req.headers.get("x-hub-signature-256"), cfg.webhook_secret)) return NextResponse.json({ error: "invalid signature" }, { status: 401 });
  const id = req.headers.get("x-github-delivery"), event = req.headers.get("x-github-event");
  if (!id || !event) return NextResponse.json({ error: "delivery and event headers required" }, { status: 400 });
  if (event === "ping") return NextResponse.json({ ok: true });
  try {
    const accepted = ingestWebhook(id, event, JSON.parse(body), cfg);
    return NextResponse.json({ accepted, duplicate: !accepted }, { status: 202 });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "invalid webhook" }, { status: 400 });
  }
}
