import { NextResponse } from 'next/server';
import { requireAgentLoopAuth } from '@/lib/agent-loop/http-auth';
import { analyze,configuredProfile,efficiencyQuery,readEfficiency } from '@/lib/deliveries/efficiency';
export async function GET(req:Request){
 const unauthorized=requireAgentLoopAuth(req);if(unauthorized)return unauthorized;
 const p=efficiencyQuery.safeParse(Object.fromEntries(new URL(req.url).searchParams));if(!p.success)return NextResponse.json({error:'Invalid filters'},{status:400});
 const s=readEfficiency(p.data.configuration);if(!s)return NextResponse.json({error:'Summary not available; run blackbox efficiency worker'},{status:503});
 try{return NextResponse.json(analyze(s,p.data,configuredProfile()),{headers:{'Cache-Control':'no-store'}});}catch(e){return NextResponse.json({error:e instanceof Error?e.message:'Invalid configuration'},{status:400});}
}
