import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tmpDir } from "../../helpers/tmp";
import { clearConfigCache } from "@/lib/config";
import { withStore } from "@/lib/store";
import { saveSnapshot } from "@/lib/deliveries/ledger";
import { POST as webhook } from "@/app/api/v1/github/webhook/route";
import { GET as deliveries, POST as command } from "@/app/api/v1/deliveries/route";
import { GET as comparisons } from "@/app/api/v1/comparisons/route";
import { POST as verification } from "@/app/api/v1/deliveries/evidence/route";
import { cfg, evidence, pr } from "./fixtures";

let temp: ReturnType<typeof tmpDir>;
beforeEach(() => {
  temp = tmpDir("delivery-api");
  const config = path.join(temp.dir, "config.json");
  fs.writeFileSync(config, JSON.stringify({ deliveries: { ...cfg, webhook_secret: "github-secret", verifier_token: "verifier-secret", admin_token: "admin-secret" }, agent_loop: { bearer_token: "telemetry-secret" } }));
  vi.stubEnv("BLACKBOX_CONFIG", config); vi.stubEnv("BLACKBOX_STORE_DB", path.join(temp.dir, "store.db"));
  for (const name of ["BLACKBOX_AGENT_LOOP_TOKEN", "BLACKBOX_AGENT_LOOP_ALLOW_LOOPBACK", "BLACKBOX_DELIVERY_VERIFIER_TOKEN", "BLACKBOX_GITHUB_WEBHOOK_SECRET"]) vi.stubEnv(name, "");
  // Empty env vars deliberately override secrets, so remove only the delivery overrides for this fixture.
  delete process.env.BLACKBOX_DELIVERY_VERIFIER_TOKEN; delete process.env.BLACKBOX_GITHUB_WEBHOOK_SECRET;
  process.env.BLACKBOX_AGENT_LOOP_ALLOW_LOOPBACK = "0";
  clearConfigCache(); vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-10T12:00:00Z"));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); clearConfigCache(); temp.cleanup(); });
function request(route: string, body?: unknown, token = "telemetry-secret"): Request {
  return new Request(`http://localhost:4002/api/v1/${route}`, { method: body === undefined ? "GET" : "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
describe("delivery APIs", () => {
  it("protects reads and mutations, including loopback", async () => {
    expect((await deliveries(request("deliveries", undefined, "wrong"))).status).toBe(401);
    expect((await command(request("deliveries", { action: "assess", group_id: "x" }, "wrong"))).status).toBe(401);
    expect((await command(request("deliveries", { action: "correct", assessment_id: "x", assessment: {}, reason: "self-grading" }))).status).toBe(401);
    expect((await comparisons(request("comparisons", undefined, "wrong"))).status).toBe(401);
    expect((await deliveries(request("deliveries?basis=invalid"))).status).toBe(400);
  });
  it("accepts signed deliveries idempotently without processing network work in the request", async () => {
    const body = JSON.stringify({ action: "closed", repository: { full_name: "acme/app" }, number: 1, pull_request: { merged: true } });
    const headers = { "x-github-event": "pull_request", "x-github-delivery": "event-1", "x-hub-signature-256": `sha256=${crypto.createHmac("sha256", "github-secret").update(body).digest("hex")}` };
    const make = () => new Request("http://localhost:4002/api/v1/github/webhook", { method: "POST", headers, body });
    expect((await webhook(make())).status).toBe(202);
    expect(await (await webhook(make())).json()).toMatchObject({ duplicate: true });
    withStore(db => expect(db.prepare("SELECT state FROM delivery_jobs").get()).toEqual({ state: "queued" }));
    expect((await webhook(new Request("http://localhost:4002", { method: "POST", headers, body: body + " " }))).status).toBe(401);
  });
  it("separates trusted verification credentials from ordinary telemetry", async () => {
    saveSnapshot(pr());
    expect((await verification(request("deliveries/evidence", evidence()))).status).toBe(401);
    expect((await verification(request("deliveries/evidence", evidence(), "verifier-secret"))).status).toBe(202);
    const result = await (await deliveries(request("deliveries"))).json();
    expect(result.deliveries[0].tier).toBe("verified-clean");
    expect(result.deliveries[0].assessment).toBeNull();
  });
  it("links sessions and queues assessment without requiring repository agents to grade anything", async () => {
    saveSnapshot(pr());
    expect((await command(request("deliveries", { action: "link", link: { kind: "session", source_key: '["cli","s"]', delivery_id: pr().id } }, "admin-secret"))).status).toBe(200);
    expect((await command(request("deliveries", { action: "assess", group_id: pr().id }, "admin-secret"))).status).toBe(202);
    const response = await comparisons(request("comparisons"));
    expect(response.status).toBe(200); expect(await response.json()).toMatchObject({ comparisons: [], coverage: { total_work_items: 1 } });
  });
});
