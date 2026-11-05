import crypto from "node:crypto";
import { withTeam, teamRepos } from "./db";
import { teamConfig, teamMode } from "./config";
export const digest = (s: string) =>
  crypto.createHash("sha256").update(s).digest("hex");
export const secret = () => crypto.randomBytes(32).toString("base64url");
export interface Principal {
  memberId: string | null;
  role: "admin" | "member" | "service";
  deviceId?: string;
  repos: string[] | null;
  browser: boolean;
  verifier?: boolean;
}
export function cookie(req: Request, name: string) {
  return req.headers
    .get("cookie")
    ?.split(";")
    .map((s) => s.trim())
    .find((s) => s.startsWith(name + "="))
    ?.slice(name.length + 1);
}
export function principal(req: Request): Principal | null {
  if (!teamMode()) return null;
  return withTeam((db) => {
    const token = req.headers
      .get("authorization")
      ?.match(/^Bearer (\S+)$/)?.[1];
    if (token) {
      const d = db
        .prepare(
          `SELECT d.*,m.role,m.active FROM team_devices d LEFT JOIN team_members m ON m.id=d.member_id WHERE token_hash=? AND revoked=0`,
        )
        .get(digest(token)) as
        | {
            id: string;
            member_id: string | null;
            role: "admin" | "member";
            active: number;
            repos_json: string | null;
            verifier: number;
          }
        | undefined;
      if (!d || (d.member_id && !d.active)) return null;
      return {
        memberId: d.member_id,
        role: d.member_id ? d.role : "service",
        deviceId: d.id,
        repos: d.repos_json ? JSON.parse(d.repos_json) : null,
        browser: false,
        verifier: !!d.verifier,
      };
    }
    const tokenCookie = cookie(req, "blackbox_session");
    if (!tokenCookie) return null;
    const m = db
      .prepare(
        "SELECT m.id,m.role FROM team_sessions s JOIN team_members m ON m.id=s.member_id WHERE s.hash=? AND s.expires>? AND m.active=1",
      )
      .get(digest(tokenCookie), Date.now()) as
      { id: string; role: "admin" | "member" } | undefined;
    return m
      ? { memberId: m.id, role: m.role, repos: null, browser: true }
      : null;
  });
}
export function permittedRepos(p: Principal) {
  return teamRepos().filter((r) => !p.repos || p.repos.includes(r.id));
}
export function authorizedRepo(p: Principal, repo: string) {
  return permittedRepos(p).find(
    (r) => r.name.toLowerCase() === repo.toLowerCase(),
  );
}
export function requireTeam(
  req: Request,
  options: { admin?: boolean; device?: boolean; write?: boolean } = {},
): Principal {
  const p = principal(req);
  if (!p) throw new HttpError(401, "Sign in to Blackbox.");
  if (options.admin && p.role !== "admin")
    throw new HttpError(403, "Administrator access required.");
  if (options.device && p.verifier)
    throw new HttpError(
      403,
      "Verification credentials cannot submit telemetry",
    );
  if (options.device && !p.deviceId)
    throw new HttpError(403, "A machine credential is required.");
  if (
    options.write &&
    p.browser &&
    req.headers.get("origin") !== teamConfig().url
  )
    throw new HttpError(403, "Invalid request origin.");
  return p;
}
export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
export function sessionCookie(value: string, maxAge = 30 * 86400) {
  return `blackbox_session=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${teamConfig().url.startsWith("https:") ? "; Secure" : ""}`;
}
export function safeReturn(value: string | null) {
  return value && /^\/(?!\/)/.test(value) && !/[\\\r\n]/.test(value)
    ? value
    : "/";
}
export function issueDevice(
  memberId: string | null,
  name: string,
  repos: string[] | null = null,
  id = crypto.randomUUID(),
) {
  const token = secret();
  withTeam((db) =>
    db
      .prepare(
        "INSERT INTO team_devices(id,member_id,name,token_hash,repos_json,created_at) VALUES(?,?,?,?,?,?)",
      )
      .run(
        id,
        memberId,
        name,
        digest(token),
        repos ? JSON.stringify(repos) : null,
        new Date().toISOString(),
      ),
  );
  return { id, token };
}
