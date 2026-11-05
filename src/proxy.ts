import { NextRequest, NextResponse } from "next/server";
import { teamMode, teamConfig } from "./lib/team/config";
import { principal } from "./lib/team/auth";
export function proxy(req: NextRequest) {
  if (!teamMode()) return NextResponse.next();
  const path = req.nextUrl.pathname;
  const publicPaths = [
    "/login",
    "/api/v1/team/auth/login",
    "/api/v1/team/auth/callback",
    "/api/v1/team/pair/start",
    "/api/v1/team/pair/poll",
    "/api/v1/github/webhook",
  ];
  if (publicPaths.includes(path)) return NextResponse.next();
  const p = principal(req);
  if (!p) {
    if (path.startsWith("/api/") || path.startsWith("/v1/"))
      return NextResponse.json(
        { error: "Authentication required" },
        { status: 401 },
      );
    const url = new URL("/login", teamConfig().url || req.url);
    url.searchParams.set("return", path + req.nextUrl.search);
    return NextResponse.redirect(url);
  }
  if (
    p.browser &&
    !["GET", "HEAD", "OPTIONS"].includes(req.method) &&
    req.headers.get("origin") !== teamConfig().url
  )
    return NextResponse.json(
      { error: "Invalid request origin" },
      { status: 403 },
    );
  if (path.startsWith("/api/v1/team/")) return NextResponse.next();
  if (path === "/api/v1/deliveries/evidence" && req.method === "POST")
    return p.verifier || p.role === "admin"
      ? NextResponse.next()
      : NextResponse.json(
          { error: "Trusted verifier credential required" },
          { status: 403 },
        );
  if (p.verifier && req.method === "POST" && !path.startsWith("/api/v1/team/"))
    return NextResponse.json(
      { error: "Verification credentials cannot submit telemetry" },
      { status: 403 },
    );
  const ingest = [
    "/api/v1/usage",
    "/api/v1/observations/batch",
    "/api/v1/agent-loop/observations/batch",
    "/v1/logs",
    "/v1/traces",
  ];
  if (ingest.includes(path) && req.method === "POST")
    return p.deviceId
      ? NextResponse.next()
      : NextResponse.json(
          { error: "Machine credential required" },
          { status: 403 },
        );
  if (p.role === "service")
    return NextResponse.json(
      { error: "Member access required" },
      { status: 403 },
    );
  if (
    path.startsWith("/api/v1/settings/") ||
    (path === "/api/v1/deliveries" && req.method === "POST")
  )
    return p.role === "admin"
      ? NextResponse.next()
      : NextResponse.json(
          { error: "Administrator access required" },
          { status: 403 },
        );
  if (!["GET", "HEAD"].includes(req.method))
    return NextResponse.json(
      { error: "Use the team sync interface for writes" },
      { status: 403 },
    );
  return NextResponse.next();
}
export const config = {
  matcher: ["/((?!_next/static|_next/image|icons/|favicon.ico).*)"],
};
