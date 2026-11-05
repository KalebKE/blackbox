import crypto from "node:crypto";
import { appPrivateKey, teamConfig } from "./config";
import { teamRepos } from "./db";
const cache = new Map<string, { token: string; expires: number }>();
export function appJwt() {
  const now = Math.floor(Date.now() / 1000),
    c = teamConfig();
  const enc = (v: unknown) =>
    Buffer.from(JSON.stringify(v)).toString("base64url");
  const text =
    enc({ alg: "RS256", typ: "JWT" }) +
    "." +
    enc({ iat: now - 60, exp: now + 540, iss: c.appId });
  return (
    text +
    "." +
    crypto
      .sign("RSA-SHA256", Buffer.from(text), appPrivateKey())
      .toString("base64url")
  );
}
export async function githubRequest<T>(
  path: string,
  token: string,
  init: RequestInit = {},
): Promise<T> {
  if (!path.startsWith("/") || path.startsWith("//"))
    throw new Error("Invalid GitHub API path");
  const r = await fetch("https://api.github.com" + path, {
    ...init,
    redirect: "error",
    signal: AbortSignal.timeout(30000),
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      ...init.headers,
    },
  });
  if (!r.ok) throw new Error(`GitHub returned ${r.status}`);
  return r.json();
}
export async function installationToken(installation: string) {
  const old = cache.get(installation);
  if (old && old.expires > Date.now() + 60000) return old.token;
  const value = await githubRequest<{ token: string; expires_at: string }>(
    `/app/installations/${encodeURIComponent(installation)}/access_tokens`,
    appJwt(),
    { method: "POST" },
  );
  cache.set(installation, {
    token: value.token,
    expires: Date.parse(value.expires_at),
  });
  return value.token;
}
export async function repositoryToken(path: string) {
  const name = path.match(/^\/repos\/([^/]+\/[^/?]+)/)?.[1];
  const repo = teamRepos().find(
    (r) => r.name.toLowerCase() === name?.toLowerCase(),
  );
  if (!repo) throw new Error("Repository is not registered with this team");
  return installationToken(repo.installation_id);
}
export async function registerRepository(name: string) {
  const match = /^[\w.-]+\/[\w.-]+$/.test(name);
  if (!match) throw new Error("Expected owner/repository");
  const installation = await githubRequest<{ id: number }>(
    `/repos/${name}/installation`,
    appJwt(),
  );
  const repo = await githubRequest<{ id: number; full_name: string }>(
    `/repos/${name}`,
    await installationToken(String(installation.id)),
  );
  return {
    id: String(repo.id),
    name: repo.full_name,
    installation_id: String(installation.id),
  };
}
