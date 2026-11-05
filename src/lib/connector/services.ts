import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { configPath } from "../config";
import { connectorDir } from "./state";
const label = "com.blackbox.collector";
export function cliPath() {
  return (
    process.env.BLACKBOX_CLI_PATH ??
    path.resolve(
      process.env.BLACKBOX_PACKAGE_ROOT ?? process.cwd(),
      "bin/blackbox.js",
    )
  );
}
const xml = (s: string) =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
const systemd = (s: string) =>
  '"' + s.replace(/%/g, "%%").replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
export function serviceDefinition(
  platform = process.platform,
  home = os.homedir(),
) {
  const args = [process.execPath, cliPath(), "collector", "run"];
  if (platform === "darwin")
    return {
      file: path.join(home, "Library/LaunchAgents", label + ".plist"),
      content: `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>Label</key><string>${label}</string><key>ProgramArguments</key><array>${args.map((a) => `<string>${xml(a)}</string>`).join("")}</array><key>EnvironmentVariables</key><dict><key>BLACKBOX_CONFIG</key><string>${xml(configPath())}</string><key>BLACKBOX_CONNECTOR_DIR</key><string>${xml(connectorDir())}</string><key>PATH</key><string>${xml(process.env.PATH ?? "/usr/bin:/bin")}</string></dict><key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>15</integer><key>StandardErrorPath</key><string>${xml(path.join(connectorDir(), "collector.log"))}</string></dict></plist>`,
    };
  if (platform === "linux")
    return {
      file: path.join(home, ".config/systemd/user/blackbox-collector.service"),
      content: `[Unit]\nDescription=Blackbox telemetry collector\nAfter=network.target\n[Service]\nExecStart=${args.map(systemd).join(" ")}\nEnvironment=${systemd("BLACKBOX_CONFIG=" + configPath())} ${systemd("BLACKBOX_CONNECTOR_DIR=" + connectorDir())} ${systemd("PATH=" + (process.env.PATH ?? "/usr/bin:/bin"))}\nRestart=on-failure\nRestartSec=15\n[Install]\nWantedBy=default.target\n`,
    };
  throw new Error(
    "Automatic services support macOS and Linux; use collector run elsewhere",
  );
}
export function manageService(action: "install" | "uninstall", dryRun = false) {
  const def = serviceDefinition();
  if (dryRun) return def;
  if (action === "install") {
    fs.mkdirSync(path.dirname(def.file), { recursive: true });
    fs.mkdirSync(connectorDir(), { recursive: true, mode: 0o700 });
    fs.writeFileSync(def.file, def.content, { mode: 0o600 });
  }
  if (process.platform === "darwin") {
    const domain = `gui/${process.getuid!()}`;
    try {
      execFileSync("launchctl", ["bootout", domain + "/" + label], {
        stdio: "ignore",
      });
    } catch {}
    if (action === "install")
      execFileSync("launchctl", ["bootstrap", domain, def.file], {
        stdio: "pipe",
      });
  } else {
    if (action === "uninstall") {
      try {
        execFileSync(
          "systemctl",
          ["--user", "disable", "--now", "blackbox-collector.service"],
          { stdio: "pipe" },
        );
      } catch {}
    } else {
      execFileSync("systemctl", ["--user", "daemon-reload"], { stdio: "pipe" });
      execFileSync(
        "systemctl",
        ["--user", "enable", "--now", "blackbox-collector.service"],
        { stdio: "pipe" },
      );
    }
  }
  if (action === "uninstall") fs.rmSync(def.file, { force: true });
  return { installed: action === "install", file: def.file };
}
export function registerMcp() {
  const results = [];
  for (const binary of ["claude", "codex"]) {
    try {
      execFileSync(binary, ["--version"], { stdio: "ignore", timeout: 5000 });
    } catch {
      results.push({ client: binary, status: "not installed" });
      continue;
    }
    try {
      execFileSync(binary, ["mcp", "get", "blackbox"], {
        stdio: "ignore",
        timeout: 10000,
      });
      results.push({
        client: binary,
        status: "already configured; existing entry preserved",
      });
      continue;
    } catch {}
    const args =
      binary === "claude"
        ? [
            "mcp",
            "add",
            "--scope",
            "user",
            "--transport",
            "stdio",
            "blackbox",
            "--",
            process.execPath,
            cliPath(),
            "mcp",
          ]
        : ["mcp", "add", "blackbox", "--", process.execPath, cliPath(), "mcp"];
    try {
      execFileSync(binary, args, { stdio: "pipe", timeout: 15000 });
      results.push({ client: binary, status: "configured" });
    } catch {
      results.push({
        client: binary,
        status: "registration failed",
        command: [binary, ...args],
      });
    }
  }
  return results;
}
