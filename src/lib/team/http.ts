import { NextResponse } from "next/server";
import crypto from "node:crypto";
import { z } from "zod";
import { withTeam, teamRepos } from "./db";
import { teamMode, teamConfig } from "./config";
import {
  cookie,
  digest,
  secret,
  HttpError,
  requireTeam,
  sessionCookie,
  safeReturn,
  issueDevice,
  permittedRepos,
} from "./auth";
import { githubRequest, registerRepository } from "./github-app";
import { ingestSync } from "./sync";
import { readBody } from "../deliveries/http";
import {
  analyzeDashboard,
  readEfficiency,
  configuredProfile,
  efficiencyQuery,
  bucket,
} from "../deliveries/efficiency";
import { rankCandidates } from "../deliveries/task-comparison";
const reply = (v: unknown, status = 200) =>
  NextResponse.json(v, { status, headers: { "Cache-Control": "no-store" } });
async function body(req: Request) {
  return JSON.parse(await readBody(req, 8 * 1024 * 1024));
}
const nameSchema = z.string().trim().min(1).max(100);
export async function teamHttp(req: Request): Promise<Response> {
  if (!teamMode()) return reply({ error: "Team mode is not enabled" }, 404);
  const path = new URL(req.url).pathname.replace("/api/v1/team/", ""),
    url = new URL(req.url),
    cfg = teamConfig();
  try {
    if (path === "auth/login" && req.method === "GET") {
      if (!cfg.clientId || !cfg.clientSecret || !cfg.url)
        throw new HttpError(
          503,
          "Configure the GitHub App and team URL first.",
        );
      const state = secret();
      withTeam((db) => {
        db.prepare("DELETE FROM team_oauth WHERE expires<?").run(Date.now());
        db.prepare("INSERT INTO team_oauth VALUES(?,?,?)").run(
          digest(state),
          safeReturn(url.searchParams.get("return")),
          Date.now() + 600000,
        );
      });
      const target = new URL("https://github.com/login/oauth/authorize");
      target.searchParams.set("client_id", cfg.clientId);
      target.searchParams.set(
        "redirect_uri",
        cfg.url + "/api/v1/team/auth/callback",
      );
      target.searchParams.set("state", state);
      return new Response(null, {
        status: 302,
        headers: {
          Location: target.href,
          "Set-Cookie": `blackbox_oauth=${state}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600${cfg.url.startsWith("https:") ? "; Secure" : ""}`,
        },
      });
    }
    if (path === "auth/callback" && req.method === "GET") {
      const state = url.searchParams.get("state"),
        code = url.searchParams.get("code");
      if (!state || !code || cookie(req, "blackbox_oauth") !== state)
        throw new HttpError(400, "Invalid sign-in state");
      const entry = withTeam((db) =>
        db.transaction(() => {
          const row = db
            .prepare(
              "SELECT return_to FROM team_oauth WHERE hash=? AND expires>?",
            )
            .get(digest(state), Date.now()) as
            { return_to: string } | undefined;
          db.prepare("DELETE FROM team_oauth WHERE hash=?").run(digest(state));
          return row;
        })(),
      );
      if (!entry) throw new HttpError(400, "Sign-in expired");
      const response = await fetch(
        "https://github.com/login/oauth/access_token",
        {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(30000),
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            client_id: cfg.clientId,
            client_secret: cfg.clientSecret,
            code,
            redirect_uri: cfg.url + "/api/v1/team/auth/callback",
          }),
        },
      );
      const grant = await response.json();
      if (!response.ok || !grant.access_token)
        throw new HttpError(401, "GitHub sign-in failed");
      const user = await githubRequest<{ id: number; login: string }>(
        "/user",
        grant.access_token,
      );
      const token = withTeam((db) =>
        db.transaction(() => {
          const id = String(user.id);
          if (id === cfg.bootstrap)
            db.prepare(
              "INSERT OR IGNORE INTO team_members VALUES(?,?,'admin',1)",
            ).run(id, user.login);
          const member = db
            .prepare("SELECT active FROM team_members WHERE id=?")
            .get(id) as { active: number } | undefined;
          if (!member?.active)
            throw new HttpError(
              403,
              "Ask a Blackbox administrator for an invitation.",
            );
          db.prepare("UPDATE team_members SET login=? WHERE id=?").run(
            user.login,
            id,
          );
          const t = secret();
          db.prepare("INSERT INTO team_sessions VALUES(?,?,?)").run(
            digest(t),
            id,
            Date.now() + 30 * 86400000,
          );
          return t;
        })(),
      );
      const headers = new Headers({
        Location: cfg.url + safeReturn(entry.return_to),
      });
      headers.append("Set-Cookie", sessionCookie(token));
      headers.append(
        "Set-Cookie",
        "blackbox_oauth=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0",
      );
      return new Response(null, { status: 302, headers });
    }
    if (path === "pair/start" && req.method === "POST") {
      const input = z
        .object({ name: nameSchema })
        .strict()
        .parse(await body(req));
      const id = crypto.randomUUID(),
        pollSecret = secret();
      withTeam((db) => {
        db.prepare("DELETE FROM team_pairings WHERE expires<?").run(Date.now());
        const n = (
          db.prepare("SELECT count(*) AS n FROM team_pairings").get() as {
            n: number;
          }
        ).n;
        if (n >= 100) throw new HttpError(429, "Too many pending connections");
        db.prepare(
          "INSERT INTO team_pairings(id,secret_hash,name,expires) VALUES(?,?,?,?)",
        ).run(id, digest(pollSecret), input.name, Date.now() + 600000);
      });
      return reply({
        id,
        poll_secret: pollSecret,
        approval_url: cfg.url + "/connect?code=" + id,
        expires_in: 600,
      });
    }
    if (path === "pair/poll" && req.method === "POST") {
      const input = z
        .object({ id: z.string().uuid(), poll_secret: z.string() })
        .parse(await body(req));
      return withTeam((db) =>
        db.transaction(() => {
          const row = db
            .prepare(
              "SELECT * FROM team_pairings WHERE id=? AND secret_hash=? AND expires>?",
            )
            .get(input.id, digest(input.poll_secret), Date.now()) as
            | {
                member_id: string | null;
                name: string;
                device_id: string | null;
              }
            | undefined;
          if (!row) throw new HttpError(410, "Connection expired");
          if (!row.member_id) return reply({ status: "pending" }, 202);
          const m = db
            .prepare("SELECT active FROM team_members WHERE id=?")
            .get(row.member_id) as { active: number } | undefined;
          if (!m?.active) throw new HttpError(403, "Membership revoked");
          const device = issueDevice(row.member_id, row.name);
          db.prepare("DELETE FROM team_pairings WHERE id=?").run(input.id);
          return reply({
            status: "connected",
            device_id: device.id,
            token: device.token,
          });
        })(),
      );
    }
    const p = requireTeam(req, { write: req.method !== "GET" });
    if (path === "auth/logout" && req.method === "POST") {
      withTeam((db) =>
        db
          .prepare("DELETE FROM team_sessions WHERE hash=?")
          .run(digest(cookie(req, "blackbox_session") ?? "")),
      );
      return new Response(null, {
        status: 303,
        headers: { Location: "/login", "Set-Cookie": sessionCookie("", 0) },
      });
    }
    if (path === "pair" && req.method === "GET") {
      if (!p.browser) throw new HttpError(403, "Browser sign-in required");
      const id = url.searchParams.get("id");
      const row = withTeam((db) =>
        db
          .prepare(
            "SELECT id,name FROM team_pairings WHERE id=? AND expires>? AND member_id IS NULL",
          )
          .get(id, Date.now()),
      );
      if (!row) throw new HttpError(404, "Connection expired");
      return reply(row);
    }
    if (path === "pair/approve" && req.method === "POST") {
      if (!p.browser) throw new HttpError(403, "Browser sign-in required");
      const { id } = z.object({ id: z.string().uuid() }).parse(await body(req));
      const result = withTeam((db) =>
        db
          .prepare(
            "UPDATE team_pairings SET member_id=? WHERE id=? AND expires>? AND member_id IS NULL",
          )
          .run(p.memberId, id, Date.now()),
      );
      if (!result.changes)
        throw new HttpError(409, "Connection expired or already approved");
      return reply({ approved: true });
    }
    if (path === "manifest" && req.method === "GET")
      return reply({
        schema_version: "1.0",
        repos: permittedRepos(p),
        role: p.role,
        device_id: p.deviceId,
      });
    if (path === "sync" && req.method === "POST") {
      requireTeam(req, { device: true });
      return reply(ingestSync(await body(req), p));
    }
    if (path === "heartbeat" && req.method === "POST") {
      requireTeam(req, { device: true });
      const status = z
        .object({
          pending: z.number().int().nonnegative(),
          rejected: z.number().int().nonnegative(),
          last_scan: z.string().nullable(),
          error: z.string().max(500).nullable(),
        })
        .strict()
        .parse(await body(req));
      withTeam((db) =>
        db
          .prepare(
            "UPDATE team_devices SET last_seen=?,status_json=? WHERE id=?",
          )
          .run(new Date().toISOString(), JSON.stringify(status), p.deviceId),
      );
      return reply({ ok: true });
    }
    if (path === "disconnect" && req.method === "POST") {
      requireTeam(req, { device: true });
      withTeam((db) =>
        db
          .prepare("UPDATE team_devices SET revoked=1 WHERE id=?")
          .run(p.deviceId),
      );
      return reply({ ok: true });
    }
    if (path === "compare" && req.method === "GET") {
      if (p.role === "service")
        throw new HttpError(403, "Member access required");
      const params = Object.fromEntries(url.searchParams),
        q = efficiencyQuery.parse({
          ...params,
          window: params.window ?? "all",
        }),
        snapshot = readEfficiency(q.configuration);
      if (!snapshot) throw new HttpError(503, "Summary is being prepared");
      const profile = configuredProfile(),
        data = analyzeDashboard(snapshot, q, profile);
      const units = z.coerce
        .number()
        .nonnegative()
        .optional()
        .parse(params.work_units);
      const selected =
        units === undefined
          ? (params.bucket ?? data.task_comparison.buckets[0])
          : bucket(units, profile);
      const controls = {
        success_target: q.success_target,
        min_outcomes: q.min_outcomes,
      };
      return reply({
        bucket: selected,
        generated_at: snapshot.generated_at,
        ranked: rankCandidates(
          data.task_comparison[q.view],
          selected,
          controls,
        ),
      });
    }
    if (path === "settings" && req.method === "GET") {
      if (p.role === "service")
        throw new HttpError(403, "Member access required");
      return reply(
        withTeam((db) => ({
          role: p.role,
          member_id: p.memberId,
          repos: teamRepos(),
          members:
            p.role === "admin"
              ? db.prepare("SELECT * FROM team_members ORDER BY login").all()
              : [],
          devices: db
            .prepare(
              "SELECT id,member_id,name,repos_json,created_at,last_seen,revoked,status_json FROM team_devices WHERE ?='admin' OR member_id=? ORDER BY created_at DESC",
            )
            .all(p.role, p.memberId),
        })),
      );
    }
    if (path === "devices/revoke" && req.method === "POST") {
      const { id } = z.object({ id: z.string().uuid() }).parse(await body(req));
      const changes = withTeam((db) =>
        db
          .prepare(
            "UPDATE team_devices SET revoked=1 WHERE id=? AND (?='admin' OR member_id=?)",
          )
          .run(id, p.role, p.memberId),
      );
      if (!changes.changes) throw new HttpError(404, "Device not found");
      return reply({ ok: true });
    }
    requireTeam(req, { admin: true, write: req.method !== "GET" });
    if (path === "import/preview" && req.method === "POST") {
      requireTeam(req, { device: true });
      const { ids } = z
        .object({ ids: z.array(z.string().max(200)).max(500) })
        .parse(await body(req));
      return reply(
        withTeam((db) => ({
          already_received: (
            db
              .prepare(
                "SELECT count(*) AS n FROM team_receipts WHERE device_id=? AND id IN (SELECT value FROM json_each(?))",
              )
              .get(p.deviceId, JSON.stringify(ids)) as { n: number }
          ).n,
        })),
      );
    }
    if (path === "members" && req.method === "POST") {
      const input = z
        .object({
          login: z.string().regex(/^[a-zA-Z0-9-]{1,39}$/),
          role: z.enum(["admin", "member"]).default("member"),
        })
        .parse(await body(req));
      const r = await fetch("https://api.github.com/users/" + input.login, {
        redirect: "error",
        signal: AbortSignal.timeout(15000),
        headers: { Accept: "application/vnd.github+json" },
      });
      if (!r.ok) throw new HttpError(400, "GitHub user not found");
      const u = await r.json();
      if (String(u.id) === p.memberId && input.role !== "admin")
        throw new HttpError(400, "Cannot remove your own administrator role");
      withTeam((db) =>
        db
          .prepare(
            "INSERT INTO team_members VALUES(?,?,?,1) ON CONFLICT(id) DO UPDATE SET active=1,role=excluded.role,login=excluded.login",
          )
          .run(String(u.id), u.login, input.role),
      );
      return reply({ ok: true });
    }
    if (path === "members/revoke" && req.method === "POST") {
      const { id } = z.object({ id: z.string() }).parse(await body(req));
      if (id === p.memberId)
        throw new HttpError(400, "Cannot revoke your own membership");
      withTeam((db) =>
        db.transaction(() => {
          db.prepare("UPDATE team_members SET active=0 WHERE id=?").run(id);
          db.prepare("DELETE FROM team_sessions WHERE member_id=?").run(id);
          db.prepare("UPDATE team_devices SET revoked=1 WHERE member_id=?").run(
            id,
          );
        })(),
      );
      return reply({ ok: true });
    }
    if (path === "repos" && req.method === "POST") {
      const input = z.object({ name: nameSchema }).parse(await body(req)),
        r = await registerRepository(input.name);
      withTeam((db) =>
        db
          .prepare(
            "INSERT INTO team_repos VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,installation_id=excluded.installation_id",
          )
          .run(r.id, r.name, r.installation_id),
      );
      return reply(r);
    }
    if (path === "repos/remove" && req.method === "POST") {
      const { id } = z.object({ id: z.string() }).parse(await body(req));
      withTeam((db) => db.prepare("DELETE FROM team_repos WHERE id=?").run(id));
      return reply({ ok: true });
    }
    if (path === "devices/service" && req.method === "POST") {
      const input = z
        .object({
          name: nameSchema,
          repos: z.array(z.string()).min(1),
          verifier: z.boolean().default(false),
        })
        .parse(await body(req));
      if (input.repos.some((id) => !teamRepos().some((r) => r.id === id)))
        throw new HttpError(400, "Unknown repository");
      const device = issueDevice(null, input.name, input.repos);
      if (input.verifier)
        withTeam((db) =>
          db
            .prepare("UPDATE team_devices SET verifier=1 WHERE id=?")
            .run(device.id),
        );
      return reply(device);
    }
    throw new HttpError(404, "Unknown team endpoint");
  } catch (e) {
    return reply(
      {
        error:
          e instanceof HttpError
            ? e.message
            : e instanceof z.ZodError
              ? "Invalid request"
              : e instanceof Error
                ? e.message
                : "Request failed",
      },
      e instanceof HttpError ? e.status : 400,
    );
  }
}
