import { teamMode } from "../team/config";
import { principal } from "../team/auth";
import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { agentLoopApiConfig } from "../config";

function loopbackRequest(req: Request): boolean {
  const hostname = new URL(req.url).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return hostname === "localhost" || hostname === "::1" || hostname.startsWith("127.");
}

function sameToken(actual: string, expected: string): boolean {
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

/** Returns an HTTP response when authorization fails, otherwise null. */
export function requireAgentLoopAuth(req: Request): NextResponse | null {
  if (teamMode()) return principal(req) ? null : NextResponse.json({error:"Authentication required"},{status:401});
  const config = agentLoopApiConfig();
  if (config.allowLoopbackUnauthenticated && loopbackRequest(req)) return null;
  const header = req.headers.get("authorization") ?? "";
  const supplied = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (config.bearerToken !== null && supplied && sameToken(supplied, config.bearerToken)) {
    return null;
  }
  return NextResponse.json(
    {
      schema_version: "1.0",
      error: "unauthorized",
      message: "a valid Bearer token is required",
    },
    {
      status: 401,
      headers: { "WWW-Authenticate": "Bearer" },
    },
  );
}
