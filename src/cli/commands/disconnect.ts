import { clearConnection, teamFetch } from "../../lib/connector/state";
import { manageService } from "../../lib/connector/services";
import { printJson } from "../args";
export async function run() {
  manageService("uninstall");
  let revoked = true;
  try {
    await teamFetch("disconnect", { method: "POST", body: "{}" });
  } catch {
    revoked = false;
  }
  clearConnection();
  printJson({
    disconnected: true,
    revoked,
    history_preserved: true,
    ...(!revoked
      ? {
          action:
            "Revoke this machine in team Settings when the server is reachable.",
        }
      : {}),
  });
  return revoked ? 0 : 1;
}
