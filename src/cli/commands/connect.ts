import os from "node:os";
import { execFile } from "node:child_process";
import {
  writeConnection,
  readConnection,
  teamFetch,
  setState,
} from "../../lib/connector/state";
import { installJournal } from "../../lib/connector/collect";
import { manageService, registerMcp } from "../../lib/connector/services";
import { run as hooks } from "./hooks";
import { hasFlag, printJson } from "../args";
export async function run(argv: string[]) {
  const server = argv[0]?.replace(/\/$/, "");
  if (!server)
    throw new Error(
      "usage: blackbox connect https://blackbox.example [--no-service] [--no-browser]",
    );
  const url = new URL(server);
  if (
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  )
    throw new Error("Use the team server origin");
  if (
    url.protocol !== "https:" &&
    !(
      url.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    )
  )
    throw new Error("Team server must use HTTPS");
  if (readConnection())
    throw new Error(
      "Already connected; disconnect before changing accounts or servers",
    );
  const request = async (endpoint: string, value: unknown) => {
    const r = await fetch(server + "/api/v1/team/" + endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(value),
      redirect: "error",
      signal: AbortSignal.timeout(30000),
    });
    if (!r.ok) throw new Error(`Connection failed (${r.status})`);
    return r.json();
  };
  const pair = await request("pair/start", { name: os.hostname() });
  console.error(`Approve this machine: ${pair.approval_url}`);
  if (!hasFlag(argv, "--no-browser"))
    execFile(
      process.platform === "darwin" ? "open" : "xdg-open",
      [pair.approval_url],
      () => {},
    );
  const end = Date.now() + pair.expires_in * 1000;
  while (Date.now() < end) {
    await new Promise((r) => setTimeout(r, 2000));
    const result = await request("pair/poll", {
      id: pair.id,
      poll_secret: pair.poll_secret,
    });
    if (result.status === "pending") continue;
    writeConnection({
      server,
      token: result.token,
      device_id: result.device_id,
      connected_at: new Date().toISOString(),
    });
    installJournal();
    setState("manifest", JSON.stringify(await teamFetch("manifest")));
    await hooks(["install", "--json"]);
    const mcp = registerMcp();
    const service = hasFlag(argv, "--no-service")
      ? { installed: false }
      : manageService("install");
    printJson({
      connected: true,
      server,
      device_id: result.device_id,
      mcp,
      service,
    });
    return 0;
  }
  throw new Error("Connection approval expired");
}
