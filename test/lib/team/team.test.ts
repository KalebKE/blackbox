import { POST as verifyEvidence } from "@/app/api/v1/deliveries/evidence/route";
import { pr, evidence } from "../deliveries/fixtures";
import { saveSnapshot } from "@/lib/deliveries/ledger";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { withTeam } from "@/lib/team/db";
import {
  issueDevice,
  principal,
  requireTeam,
  digest,
  type Principal,
} from "@/lib/team/auth";
import { ingestSync, scoped } from "@/lib/team/sync";
import { teamHttp } from "@/lib/team/http";
import { teamMode } from "@/lib/team/config";
import { withStore } from "@/lib/store";
import { cleanObservation } from "@/lib/team/observation-contract";
import { proxy } from "@/proxy";
import { NextRequest } from "next/server";
let dir: string, device: ReturnType<typeof issueDevice>, p: Principal;
const makeUsage = (id = "event1", key = "request1") => ({
  id,
  kind: "usage",
  repo: "acme/app",
  payload: {
    source: "claude",
    model: "claude-test",
    session_id: "s1",
    dedup_key: key,
    ts: "2026-11-01T12:00:00Z",
    input_tokens: 100,
    output_tokens: 50,
  },
  prs: [1],
});
const send = (records: unknown[], who = p) =>
  ingestSync({ schema_version: "1.0", records }, who);
const request = (route: string, body?: unknown, token = device.token) =>
  new Request("https://blackbox.test/api/v1/team/" + route, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "blackbox-team-"));
  vi.stubEnv("BLACKBOX_STORE_DB", path.join(dir, "db.sqlite"));
  vi.stubEnv("BLACKBOX_MODE", "team");
  vi.stubEnv("BLACKBOX_TEAM_URL", "https://blackbox.test");
  vi.stubEnv("BLACKBOX_TEAM_ADMIN_GITHUB_ID", "1");
  withTeam((db) => {
    db.prepare(
      "INSERT INTO team_members VALUES('1','alice','admin',1),('2','bob','member',1)",
    ).run();
    db.prepare(
      "INSERT INTO team_repos VALUES('10','acme/app','20'),('11','acme/private','20')",
    ).run();
  });
  device = issueDevice("1", "laptop");
  p = principal(request("manifest"))!;
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});
describe("team access", () => {
  it("keeps CI verification credentials separate from telemetry and repository-scoped", async () => {
    const created = await (
      await teamHttp(
        request("devices/service", {
          name: "verifier",
          repos: ["10"],
          verifier: true,
        }),
      )
    ).json();
    const who = principal(request("manifest", undefined, created.token))!;
    expect(who.verifier).toBe(true);
    const denied = await teamHttp(
      request(
        "sync",
        { schema_version: "1.0", records: [makeUsage()] },
        created.token,
      ),
    );
    expect(denied.status).toBe(403);
    const snapshot = pr(1, { id: "github:10:1", repo_id: "10" });
    saveSnapshot(snapshot);
    const requestEvidence = (token: string, record: unknown) =>
      new Request("https://blackbox.test/api/v1/deliveries/evidence", {
        method: "POST",
        headers: { Authorization: "Bearer " + token },
        body: JSON.stringify(record),
      });
    const ordinary = issueDevice(null, "meter", ["10"]);
    expect(
      (
        await verifyEvidence(
          requestEvidence(
            ordinary.token,
            evidence(snapshot, { occurred_at: "2026-11-01T00:00:00Z" }),
          ),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await verifyEvidence(
          requestEvidence(
            created.token,
            evidence(snapshot, { occurred_at: "2026-11-01T00:00:00Z" }),
          ),
        )
      ).status,
    ).toBe(202);
    expect(
      (await verifyEvidence(requestEvidence(created.token, evidence(pr()))))
        .status,
    ).toBe(403);
  });

  it("binds GitHub sign-in to the initiating browser and an invited identity", async () => {
    vi.stubEnv("BLACKBOX_GITHUB_APP_CLIENT_ID", "app-client");
    vi.stubEnv("BLACKBOX_GITHUB_APP_CLIENT_SECRET", "app-secret");
    const start = await teamHttp(
      new Request(
        "https://blackbox.test/api/v1/team/auth/login?return=%2Fconnect%3Fcode%3Dtest",
      ),
    );
    const state = new URL(start.headers.get("location")!).searchParams.get(
      "state",
    )!;
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ access_token: "test-github-grant" }),
      )
      .mockResolvedValueOnce(Response.json({ id: 2, login: "bob" }));
    vi.stubGlobal("fetch", fetcher);
    const callback =
      "https://blackbox.test/api/v1/team/auth/callback?state=" +
      state +
      "&code=test-code";
    expect((await teamHttp(new Request(callback))).status).toBe(400);
    expect(fetcher).not.toHaveBeenCalled();
    const response = await teamHttp(
      new Request(callback, { headers: { cookie: "blackbox_oauth=" + state } }),
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      "https://blackbox.test/connect?code=test",
    );
    const session = response.headers
      .get("set-cookie")!
      .match(/blackbox_session=([^;]+)/)![1];
    expect(
      principal(
        new Request("https://blackbox.test/", {
          headers: { cookie: "blackbox_session=" + session },
        }),
      )?.memberId,
    ).toBe("2");
    expect(
      (
        await teamHttp(
          new Request(callback, {
            headers: { cookie: "blackbox_oauth=" + state },
          }),
        )
      ).status,
    ).toBe(400);
    vi.unstubAllGlobals();
  });

  it("binds credentials to members, revokes immediately, and ignores forged identities", () => {
    expect(p.memberId).toBe("1");
    expect(p.role).toBe("admin");
    withTeam((db) =>
      db.prepare("UPDATE team_devices SET revoked=1 WHERE id=?").run(device.id),
    );
    expect(principal(request("manifest"))).toBeNull();
  });
  it("rejects cookie writes from a different origin", () => {
    withTeam((db) =>
      db
        .prepare("INSERT INTO team_sessions VALUES(?,?,?)")
        .run(digest("session"), "1", Date.now() + 10000),
    );
    const r = new Request("https://blackbox.test/api/v1/team/members", {
      method: "POST",
      headers: {
        cookie: "blackbox_session=session",
        origin: "https://evil.test",
      },
    });
    expect(() => requireTeam(r, { write: true })).toThrow("origin");
  });
  it("protects old API routes and pages, even on localhost", () => {
    for (const route of [
      "/",
      "/api/v1/usage",
      "/api/v1/discipline",
      "/api/v1/settings/assessor",
      "/v1/logs",
    ]) {
      const r = proxy(new NextRequest("http://localhost:4002" + route));
      expect([307, 401]).toContain(r.status);
    }
    expect(proxy(new NextRequest("http://localhost:4002/login")).status).toBe(
      200,
    );
  });
  it("keeps standalone mode unauthenticated", () => {
    vi.stubEnv("BLACKBOX_MODE", "standalone");
    expect(teamMode()).toBe(false);
    expect(proxy(new NextRequest("http://localhost:4002/"))?.status).toBe(200);
  });
  it("restricts CI to assigned repositories and denies team-wide reads", async () => {
    const ci = issueDevice(null, "ci", ["10"]),
      cp = principal(request("manifest", undefined, ci.token))!;
    expect(
      send([{ ...makeUsage(), repo: "acme/private" }], cp).results[0].status,
    ).toBe("rejected");
    const manifest = await (
      await teamHttp(request("manifest", undefined, ci.token))
    ).json();
    expect(manifest.repos).toHaveLength(1);
    expect(
      (await teamHttp(request("settings", undefined, ci.token))).status,
    ).toBe(403);
  });
  it("pairs only after browser approval, issues the token once, and handles revocation", async () => {
    const r = await teamHttp(
        new Request("https://blackbox.test/api/v1/team/pair/start", {
          method: "POST",
          body: JSON.stringify({ name: "workstation" }),
        }),
      ),
      pair = await r.json();
    expect(
      (
        await teamHttp(
          request(
            "pair/poll",
            { id: pair.id, poll_secret: pair.poll_secret },
            "",
          ),
        )
      ).status,
    ).toBe(202);
    withTeam((db) => {
      db.prepare("INSERT INTO team_sessions VALUES(?,?,?)").run(
        digest("s"),
        "2",
        Date.now() + 10000,
      );
    });
    const approve = new Request(
      "https://blackbox.test/api/v1/team/pair/approve",
      {
        method: "POST",
        headers: {
          cookie: "blackbox_session=s",
          origin: "https://blackbox.test",
        },
        body: JSON.stringify({ id: pair.id }),
      },
    );
    expect((await teamHttp(approve)).status).toBe(200);
    const result = await (
      await teamHttp(
        request(
          "pair/poll",
          { id: pair.id, poll_secret: pair.poll_secret },
          "",
        ),
      )
    ).json();
    expect(result.token).toBeTruthy();
    expect(
      principal(request("manifest", undefined, result.token))?.memberId,
    ).toBe("2");
    expect(
      (
        await teamHttp(
          request(
            "pair/poll",
            { id: pair.id, poll_secret: pair.poll_secret },
            "",
          ),
        )
      ).status,
    ).toBe(410);
  });
  it("does not expose stored credentials in settings", async () => {
    const body = await (await teamHttp(request("settings"))).text();
    expect(body).not.toContain(device.token);
    expect(body).not.toContain(digest(device.token));
  });
});
describe("team metering", () => {
  it("commits once across lost acknowledgments, rejects ID collisions, and merges revised streaming counts", () => {
    expect(send([makeUsage()]).results[0].status).toBe("accepted");
    expect(send([makeUsage()]).results[0].status).toBe("duplicate");
    const changed = makeUsage();
    changed.payload.output_tokens = 100;
    expect(send([changed]).results[0].status).toBe("rejected");
    changed.id = "revision2";
    expect(send([changed]).results[0].status).toBe("accepted");
    expect(
      withStore((db) =>
        db
          .prepare(
            "SELECT COUNT(*) n,SUM(output_tokens) tokens FROM usage_events",
          )
          .get(),
      ),
    ).toEqual({ n: 1, tokens: 100 });
  });
  it("isolates machine-local IDs but combines two developers on one PR", () => {
    send([makeUsage()]);
    const other = issueDevice("2", "desktop"),
      op = principal(request("manifest", undefined, other.token))!;
    expect(send([makeUsage()], op).results[0].status).toBe("accepted");
    expect(
      withStore((db) =>
        db.prepare("SELECT count(*) n FROM usage_events").get(),
      ),
    ).toEqual({ n: 2 });
    expect(
      withStore((db) =>
        db
          .prepare("SELECT count(DISTINCT delivery_id) n FROM delivery_links")
          .get(),
      ),
    ).toEqual({ n: 1 });
  });
  it("deduplicates copied native request records across machines", () => {
    const u = {
      ...makeUsage(),
      payload: { ...makeUsage().payload, native_id: "provider-unique-request" },
    };
    send([u]);
    const d = issueDevice("2", "copy"),
      other = principal(request("manifest", undefined, d.token))!;
    send([u], other);
    expect(
      withStore((db) =>
        db.prepare("SELECT count(*) n FROM usage_events").get(),
      ),
    ).toEqual({ n: 1 });
  });
  it("links late context without changing spend and rejects conflicting PR reassignment", () => {
    send([{ ...makeUsage(), prs: [] }]);
    expect(
      send([
        {
          id: "context",
          kind: "context",
          repo: "acme/app",
          payload: { source: "claude", session: "s1", pr: 2, revision: 1 },
        },
      ]).results[0].status,
    ).toBe("accepted");
    expect(
      withStore((db) =>
        db.prepare("SELECT delivery_id FROM delivery_links").get(),
      ),
    ).toEqual({ delivery_id: "github:10:2" });
    expect(
      send([
        {
          id: "conflict",
          kind: "context",
          repo: "acme/app",
          payload: { source: "claude", session: "s1", pr: 3, revision: 2 },
        },
      ]).results[0].status,
    ).toBe("rejected");
  });
  it("rejects raw content and repository spoofing and leaves other batch records usable", () => {
    const bad = {
      ...makeUsage(),
      payload: { ...makeUsage().payload, prompt: "private" },
    };
    expect(
      send([bad, { ...makeUsage("ok"), repo: "acme/app" }]).results.map(
        (r) => r.status,
      ),
    ).toEqual(["rejected", "accepted"]);
    expect(
      send([{ ...makeUsage("outside"), repo: "elsewhere/private" }]).results[0]
        .status,
    ).toBe("rejected");
  });
  it("retains unknown historical contributor identity and rejects member imports", () => {
    send([{ ...makeUsage(), historical: true }]);
    expect(
      withStore((db) =>
        db.prepare("SELECT member_id,historical FROM team_origins").get(),
      ),
    ).toEqual({ member_id: null, historical: 1 });
    const d = issueDevice("2", "bob");
    expect(
      send(
        [{ ...makeUsage("history2"), historical: true }],
        principal(request("manifest", undefined, d.token))!,
      ).results[0].status,
    ).toBe("rejected");
  });
  it("removes arbitrary observation attributes and nested content", () => {
    const raw = {
      schema_version: "1.0",
      event_id: crypto.randomUUID(),
      event_name: "agent_loop.task.admitted",
      occurred_at: "2026-11-01T12:00:00Z",
      producer: {
        name: "test",
        version: "1",
        environment: "test",
        secret: "PRIVATE",
      },
      loop: { name: "test", version: "1" },
      task_id: "t",
      episode_id: "e",
      attributes: { prompt: "PRIVATE" },
      payload: {
        github: { repository_id: "10", pull_request: 1, prompt: "PRIVATE" },
        prompt: "PRIVATE",
      },
    };
    expect(JSON.stringify(cleanObservation(raw))).not.toContain("PRIVATE");
    expect(
      send([
        { id: "obs", kind: "observation", repo: "acme/private", payload: raw },
      ]).results[0].status,
    ).toBe("rejected");
    expect(
      send([{ id: "obs", kind: "observation", repo: "acme/app", payload: raw }])
        .results[0].status,
    ).toBe("accepted");
    expect(
      withStore((db) =>
        db.prepare("SELECT task_id FROM agent_loop_tasks").get(),
      ),
    ).toEqual({ task_id: scoped(device.id, "t") });
  });
});
