import fs from "node:fs";
import { loadConfig } from "../config";

export function teamMode(): boolean {
  const mode =
    process.env.BLACKBOX_MODE ?? loadConfig().team?.mode ?? "standalone";
  if (mode !== "team" && mode !== "standalone")
    throw new Error("BLACKBOX_MODE must be standalone or team");
  return mode === "team";
}
export function teamConfig() {
  const c = loadConfig().team ?? {};
  const value = (key: string, field: string) =>
    process.env[key] ?? (typeof c[field] === "string" ? c[field] : "");
  return {
    url: value("BLACKBOX_TEAM_URL", "url").replace(/\/$/, ""),
    bootstrap: value("BLACKBOX_TEAM_ADMIN_GITHUB_ID", "admin_github_id"),
    clientId: value("BLACKBOX_GITHUB_APP_CLIENT_ID", "client_id"),
    clientSecret: value("BLACKBOX_GITHUB_APP_CLIENT_SECRET", "client_secret"),
    appId: value("BLACKBOX_GITHUB_APP_ID", "app_id"),
    privateKeyFile: value(
      "BLACKBOX_GITHUB_APP_PRIVATE_KEY_FILE",
      "private_key_file",
    ),
  };
}
export function appPrivateKey() {
  return fs.readFileSync(teamConfig().privateKeyFile, "utf8");
}
