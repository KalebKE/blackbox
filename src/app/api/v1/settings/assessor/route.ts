import { teamMode } from "@/lib/team/config";
import { requireTeam } from "@/lib/team/auth";
import { NextResponse } from 'next/server';
import { readAssessorSettings, saveAssessorSettings, SettingsError } from '@/lib/deliveries/assessor-settings';
import { readBody } from '@/lib/deliveries/http';

export const dynamic = 'force-dynamic';

/** This editor belongs to the localhost UI, not the telemetry ingestion boundary. */
function localEditor(req: Request) {
  if (teamMode()) { try { requireTeam(req,{admin:true,write:req.method!=="GET"});return true; } catch { return false; } }
  const url = new URL(req.url);
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const loopback = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
  const origin = req.headers.get('origin');
  const host = req.headers.get('host');
  const forwardedHost = req.headers.get('x-forwarded-host');
  const forwardedFor = req.headers.get('x-forwarded-for');
  return loopback && (!host || host === url.host) && (!forwardedHost || forwardedHost === url.host)
    && (!forwardedFor || forwardedFor.split(',').every(ip => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ip.trim())))
    && req.headers.get('sec-fetch-site') === 'same-origin'
    && req.headers.get('x-blackbox-settings') === '1'
    && (origin ? origin === url.origin : req.method === 'GET');
}
function reply(value: unknown, status = 200) {
  return NextResponse.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
}
function failure(error: unknown) {
  return error instanceof SettingsError ? reply({ error: error.message }, error.status) : reply({ error: 'Could not load assessor settings.' }, 500);
}
export async function GET(req: Request) {
  if (!localEditor(req)) return reply({ error: 'Open settings from the localhost dashboard.' }, 403);
  try { return reply(readAssessorSettings()); } catch (error) { return failure(error); }
}
export async function PUT(req: Request) {
  if (!localEditor(req)) return reply({ error: 'Open settings from the localhost dashboard.' }, 403);
  if (!req.headers.get('content-type')?.startsWith('application/json')) return reply({ error: 'Expected JSON settings.' }, 415);
  let body: unknown;
  try { body = JSON.parse(await readBody(req, 16384)); } catch { return reply({ error: 'Invalid or oversized settings request.' }, 400); }
  try { return reply(saveAssessorSettings(body)); } catch (error) { return failure(error); }
}
