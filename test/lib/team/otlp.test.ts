import { expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { withTeam } from "@/lib/team/db";
import { issueDevice } from "@/lib/team/auth";
import { handleOtlpHttp } from "@/lib/agent-loop/otlp";
import { withStore } from "@/lib/store";
it("authenticates OTLP, scopes its repository, and stores no raw prompts on the team server", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "blackbox-team-otlp-"));
  vi.stubEnv("BLACKBOX_STORE_DB", path.join(dir, "db"));
  vi.stubEnv("BLACKBOX_MODE", "team");
  try {
    withTeam((db) =>
      db.prepare("INSERT INTO team_repos VALUES('10','acme/app','20')").run(),
    );
    const device = issueDevice(null, "ci", ["10"]);
    const observation = {
      schema_version: "1.0",
      event_id: "e",
      event_name: "agent_loop.task.admitted",
      occurred_at: "2026-11-01T00:00:00Z",
      producer: { name: "ci", version: "1", environment: "test" },
      loop: { name: "test", version: "1" },
      task_id: "task",
      episode_id: "episode",
      attributes: { prompt: "SECRET" },
      payload: {
        github: { repository_id: "10", pull_request: 1 },
        prompt: "SECRET",
      },
    };
    const body = JSON.stringify({
      resourceLogs: [
        {
          scopeLogs: [
            {
              logRecords: [
                { body: { stringValue: JSON.stringify(observation) } },
              ],
            },
          ],
        },
      ],
    });
    const request = (auth: boolean) =>
      new Request("https://blackbox.test/v1/logs", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(auth ? { Authorization: "Bearer " + device.token } : {}),
        },
        body,
      });
    expect((await handleOtlpHttp(request(false), "logs")).status).toBe(401);
    const response = await handleOtlpHttp(request(true), "logs");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({});
    expect(
      withStore((db) =>
        db.prepare("SELECT count(*) n FROM agent_loop_observations").get(),
      ),
    ).toEqual({ n: 1 });
    expect(
      JSON.stringify(
        withStore((db) =>
          db.prepare("SELECT envelope_json FROM agent_loop_observations").all(),
        ),
      ),
    ).not.toContain("SECRET");
    expect(
      withStore((db) =>
        db.prepare("SELECT count(*) n FROM agent_loop_transport_records").get(),
      ),
    ).toEqual({ n: 0 });
  } finally {
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
