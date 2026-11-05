import { teamMode } from "@/lib/team/config";
import { requireTeam } from "@/lib/team/auth";
import { ingestSync,usageSchema } from "@/lib/team/sync";
import { hash } from "@/lib/deliveries/ledger";
import { readBody } from "@/lib/deliveries/http";
import { NextResponse } from "next/server";
import { pushUsage } from "@/lib/push";

export async function POST(req: Request): Promise<NextResponse> {
  let body: unknown;
  try {
    body = JSON.parse(await readBody(req,1024*1024));
  } catch {
    return NextResponse.json({ errors: { _: "invalid JSON body" } }, { status: 400 });
  }
  if(teamMode()){try{const p=requireTeam(req,{device:true}),raw=body as Record<string,unknown>;const picked=Object.fromEntries(Object.keys(usageSchema.shape).filter(k=>k in raw).map(k=>[k,raw[k]]));const payload=usageSchema.parse({...picked,model:raw.model??null,session_id:raw.session_id??null});const record={kind:"usage",repo:raw.project,payload};return NextResponse.json(ingestSync({schema_version:"1.0",records:[{...record,id:hash(record)}]},p));}catch{return NextResponse.json({error:"Usage must identify a permitted repository in project"},{status:400});}}
  const result = pushUsage(body);
  if ("errors" in result) return NextResponse.json(result, { status: 422 });
  return NextResponse.json({ status: result.ok }, { status: 200 });
}
