import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tmpDir } from "../../helpers/tmp";
import { getOffset, withStore } from "@/lib/store";
import { GitHubClient, ingestWebhook, signatureValid, syncRepository, type Fetcher } from "@/lib/deliveries/github";
import { snapshots } from "@/lib/deliveries/ledger";
import { cfg, pr } from "./fixtures";
import crypto from "node:crypto";

let temp: ReturnType<typeof tmpDir>, store: string;
beforeEach(() => { temp = tmpDir("delivery-github"); store = path.join(temp.dir, "store.db"); vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-10T12:00:00Z")); });
afterEach(() => { vi.useRealTimers(); temp.cleanup(); });
function github(merged = true, reverts = false, fail = false): Fetcher {
  return async url => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith("/pulls")) return Response.json([{ number: 1, updated_at: "2026-11-01T00:00:00Z" }]);
    if (path === "/repos/acme/app") return Response.json({ id: 42, full_name: "acme/app", default_branch: "main" });
    if (path.endsWith("/pulls/1")) return Response.json({ number: 1, html_url: pr().url, title: pr().title, body: "Fixes #7", state: "closed", created_at: pr().created_at, updated_at: pr().updated_at, closed_at: pr().closed_at, merged_at: merged ? pr().merged_at : null, merge_commit_sha: pr().merge_sha, base: { sha: pr().base_sha, ref: "main" }, head: { sha: pr().head_sha } });
    if (path.endsWith("/files")) return fail ? new Response("denied", { status: 403 }) : Response.json([{ ...pr().files[0], patch: "+test.skip('guard');\n-expect(value).toBe(1);" }]);
    if (path.endsWith("/pulls/1/commits")) return Response.json([{ sha: pr().head_sha }]);
    if (path.endsWith("/check-runs")) return Response.json({ check_runs: [{ name: "CI", app: { id: 1 }, head_sha: pr().head_sha, conclusion: "success", html_url: "https://github.com/acme/app/actions/1" }] });
    if (path.endsWith("/issues/7")) return Response.json({ title: "Cache lookup", body: "Preserve missing-key behavior" });
    if (path.endsWith("/commits")) return Response.json(reverts ? [{ sha: "e".repeat(40), html_url: "https://github.com/acme/app/commit/revert", commit: { message: `This reverts commit ${pr().merge_sha}.` } }] : []);
    if (path.endsWith("/timeline")) return Response.json([]);
    throw new Error(`unexpected resource ${path}`);
  };
}
describe("GitHub integration", () => {
  it("validates raw HMAC signatures and queues only enabled repositories", () => {
    const body = '{"value":"π"}', secret = "secret";
    const signature = `sha256=${crypto.createHmac("sha256", secret).update(body).digest("hex")}`;
    expect(signatureValid(body, signature, secret)).toBe(true); expect(signatureValid(body + " ", signature, secret)).toBe(false);
    expect(signatureValid(body, signature, undefined)).toBe(false);
    expect(ingestWebhook("1", "pull_request", { repository: { full_name: "acme/app" }, number: 1 }, cfg, store)).toBe(true);
    expect(() => ingestWebhook("2", "pull_request", { repository: { full_name: "other/app" }, number: 1 }, cfg, store)).toThrow("not enabled");
  });
  it("records merge identity independent of commit count and captures integrity findings", async () => {
    const s = await new GitHubClient(undefined, github()).snapshot("acme/app", 1, cfg);
    expect(s).toMatchObject({ id: "github:42:1", merge_sha: pr().merge_sha, audit_complete: true });
    expect(s.integrity_findings).toHaveLength(2); expect(s.linked_issues).toHaveLength(1);
    const closed = await new GitHubClient(undefined, github(false)).snapshot("acme/app", 1, cfg);
    expect(closed.merge_sha).toBeNull(); expect(closed.audit_complete).toBe(false);
  });
  it("reconciles missed webhooks, deduplicates repeat syncs, and does not advance on API failure", async () => {
    const client = new GitHubClient(undefined, github());
    await syncRepository("acme/app", { cfg, client, storePath: store });
    await syncRepository("acme/app", { cfg, client, since: "2026-10-01T00:00:00Z", storePath: store });
    expect(withStore(snapshots, store)).toHaveLength(1);
    const prior = withStore(db => getOffset(db, "delivery-github", "acme/app"), store);
    vi.setSystemTime(new Date("2026-11-11T12:00:00Z"));
    await expect(syncRepository("acme/app", { cfg, client: new GitHubClient(undefined, github(true, false, true)), since: "2026-10-01T00:00:00Z", storePath: store })).rejects.toThrow("403");
    expect(withStore(db => getOffset(db, "delivery-github", "acme/app"), store)).toBe(prior);
    expect(withStore(snapshots, store)[0]).toMatchObject({ merged_at: pr().merged_at, context_complete: false, sync_errors: [expect.stringContaining("403")] });
    vi.setSystemTime(new Date("2026-11-11T12:00:01Z"));
    await syncRepository("acme/app", { cfg, client, since: "2026-11-10T00:00:00Z", storePath: store });
    expect(withStore(snapshots, store)[0]).toMatchObject({ context_complete: true, sync_errors: [] });
  });
  it("retains merge metadata when survival evidence is inaccessible", async () => {
    const complete = github();
    const partial: Fetcher = (url, init) => new URL(String(url)).pathname.endsWith("/timeline")
      ? Promise.resolve(new Response("unavailable", { status: 503 })) : complete(url, init);
    await expect(syncRepository("acme/app", { cfg, client: new GitHubClient(undefined, partial), storePath: store })).rejects.toThrow("503");
    expect(withStore(snapshots, store)[0]).toMatchObject({ merged_at: pr().merged_at, context_complete: true, audit_complete: false });
  });
  it("records explicit trunk reverts instead of treating ordinary file overlap as a regression", async () => {
    const s = await new GitHubClient(undefined, github(true, true)).snapshot("acme/app", 1, cfg);
    expect(s.regression_refs).toEqual(["https://github.com/acme/app/commit/revert"]);
  });
  it("does not follow arbitrary URLs or read paths outside the selected repository", async () => {
    const client = new GitHubClient("token", github());
    await expect(client.get("https://evil.example/steal")).rejects.toThrow("unsupported");
    await expect(client.readFile("acme/app", pr().head_sha, "../secrets")).rejects.toThrow("invalid repository path");
  });
});
