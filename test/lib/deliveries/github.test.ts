import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tmpDir } from "../../helpers/tmp";
import { getOffset, withStore } from "@/lib/store";
import { GitHubClient, ingestWebhook, signatureValid, syncRepository, type Fetcher } from "@/lib/deliveries/github";
import { saveSnapshot, snapshots } from "@/lib/deliveries/ledger";
import { cfg, pr } from "./fixtures";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));

let temp: ReturnType<typeof tmpDir>, store: string;
beforeEach(() => { temp = tmpDir("delivery-github"); store = path.join(temp.dir, "store.db"); vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-10T12:00:00Z")); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); temp.cleanup(); });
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
  it("uses explicitly selected GitHub accounts without changing the active account or falling back", async () => {
    vi.mocked(execFileSync).mockReturnValue("selected-token\n");
    const request = vi.fn<Fetcher>(async () => Response.json({}));
    const client = new GitHubClient("default-token", request, { "acme/app": "personal" });
    await client.get("/repos/acme/app");
    await client.get("/repos/acme/app/pulls/1");
    expect(execFileSync).toHaveBeenCalledOnce();
    expect(execFileSync).toHaveBeenCalledWith("gh", ["auth", "token", "--hostname", "github.com", "--user", "personal"], expect.anything());
    expect(request.mock.calls[0][1]?.headers).toMatchObject({ Authorization: "Bearer selected-token" });
    await client.get("/repos/acme/other");
    expect(request.mock.calls[2][1]?.headers).toMatchObject({ Authorization: "Bearer default-token" });
    vi.mocked(execFileSync).mockImplementation(() => { throw new Error("unavailable"); });
    const missing = new GitHubClient("default-token", request, { "acme/app": "missing" });
    await expect(missing.get("/repos/acme/app")).rejects.toThrow("credential unavailable");
    expect(request).toHaveBeenCalledTimes(3);
  });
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
    // Survival is not read here: the daily git pass observes it once the window closes.
    expect(s).toMatchObject({ id: "github:42:1", merge_sha: pr().merge_sha, audit_complete: false, regression_refs: [] });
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
  it("snapshots a merged PR without reading survival evidence from the API", async () => {
    const complete = github();
    const noSurvival: Fetcher = (url, init) => {
      const p = new URL(String(url)).pathname;
      if (p === "/repos/acme/app/commits" || p.endsWith("/timeline")) throw new Error(`survival read over the API: ${p}`);
      return complete(url, init);
    };
    const s = await new GitHubClient(undefined, noSurvival).snapshot("acme/app", 1, cfg);
    expect(s).toMatchObject({ merged_at: pr().merged_at, context_complete: true, sync_errors: [], audit_complete: false });
  });
  it("resumes after imported history while retaining open and recently changed PRs", async () => {
    const old = pr(1, { audit_complete: false, context_complete: false });
    const open = pr(2, { state: "open", closed_at: null, merged_at: null });
    const recent = pr(3, { updated_at: "2026-11-09T00:00:00Z", audit_complete: false });
    for (const p of [old, open, recent]) saveSnapshot(p, store);
    const client = new GitHubClient(undefined, async () => Response.json([
      { number: 4, updated_at: "2026-11-09T00:00:00Z" },
      { number: 1, updated_at: "2026-11-01T00:00:00Z" },
    ]));
    const read = vi.spyOn(client, "snapshot").mockImplementation(async (_, n) =>
      pr(n, { updated_at: "2026-11-09T00:00:00Z", synced_at: "2026-11-10T12:00:00Z", audit_complete: true }));
    const scoped = { ...cfg, sync_since: "2026-11-05T00:00:00Z" };
    await syncRepository("acme/app", { cfg: scoped, client, storePath: store });
    // #3 is not re-read for its incomplete survival audit: the daily git pass covers that.
    expect(read.mock.calls.map(c => c[1]).sort()).toEqual([2, 4]);
    expect(withStore(snapshots, store).find(p => p.number === 3)).toEqual(recent);
    expect(withStore(snapshots, store).find(p => p.number === 1)).toEqual(old);
    read.mockClear();
    await syncRepository("acme/app", { cfg: scoped, client, storePath: store, since: "2026-10-01T00:00:00Z" });
    expect(read.mock.calls.map(c => c[1])).toContain(1);
  });
  it("does not re-read a merged PR for survival on later polls, while collecting updated PRs", async () => {
    const pending = pr(1, { merged_at: "2026-11-09T00:00:00Z", closed_at: "2026-11-09T00:00:00Z", synced_at: "2026-11-10T12:00:00Z", audit_complete: false });
    saveSnapshot(pending, store);
    const client = new GitHubClient(undefined, async () => Response.json([{ number: 2, updated_at: "2026-11-10T12:00:00Z" }]));
    const read = vi.spyOn(client, "snapshot").mockImplementation(async (_, n) => n === 1 ? pending : pr(2));
    await syncRepository("acme/app", { cfg, client, storePath: store });
    expect(read.mock.calls.map(c => c[1])).toEqual([2]);
    read.mockClear();
    for (const at of ["2026-11-10T13:00:00Z", "2026-11-11T13:00:00Z", "2026-11-17T13:00:00Z"]) {
      vi.setSystemTime(new Date(at));
      await syncRepository("acme/app", { cfg, client, storePath: store });
    }
    expect(read.mock.calls.map(c => c[1])).not.toContain(1);
  });
  it("records GitHub's diff limits as permanent, so the repository keeps syncing and does not re-read the PR", async () => {
    // patient-zero#626 (14,701 files) and MxT#141 (422 "diff is taking too long to generate", code
    // not_available) failed every hourly poll: the cursor never advanced and auto-assessment never ran.
    const tooBig: Fetcher = async (url, init) => {
      const u = new URL(String(url));
      if (u.pathname.endsWith("/pulls/1/files")) return Number(u.searchParams.get("page")) === 2
        ? Response.json({ message: "Server Error: Sorry, this diff is taking too long to generate.", errors: [{ resource: "PullRequest", field: "diff", code: "not_available" }] }, { status: 422 })
        : Response.json(Array.from({ length: 100 }, (_, i) => ({ ...pr().files[0], filename: `f${i}.ts` })));
      return github()(url, init);
    };
    const client = new GitHubClient(undefined, tooBig);
    await expect(syncRepository("acme/app", { cfg, client, storePath: store })).resolves.toHaveLength(1);
    expect(withStore(db => getOffset(db, "delivery-github", "acme/app"), store)).toBe("2026-11-10T12:00:00.000Z");
    expect(withStore(snapshots, store)[0]).toMatchObject({ context_complete: false, sync_errors: [], context_limits: [expect.stringContaining("diff")] });
    const read = vi.spyOn(client, "snapshot");
    vi.setSystemTime(new Date("2026-11-10T14:00:00Z"));
    await syncRepository("acme/app", { cfg, client: new GitHubClient(undefined, async () => Response.json([])), storePath: store });
    expect(read).not.toHaveBeenCalled();
    const capped: Fetcher = async (url, init) => {
      const u = new URL(String(url));
      if (u.pathname.endsWith("/pulls/1/files")) return Response.json(Number(u.searchParams.get("page")) <= 30
        ? Array.from({ length: 100 }, (_, i) => ({ ...pr().files[0], filename: `f${u.searchParams.get("page")}-${i}.ts` })) : []);
      return github()(url, init);
    };
    const s = await new GitHubClient(undefined, capped).snapshot("acme/app", 1, cfg);
    expect(s).toMatchObject({ context_complete: false, sync_errors: [], context_limits: [expect.stringContaining("files/commits")] });
  });
  it("names a renamed or transferred repository instead of failing with a bare fetch error", async () => {
    // Like undici: with redirect "error" a 3xx never reaches the caller, only "fetch failed".
    const moved: Fetcher = async (_, init) => {
      if (init?.redirect !== "manual") throw new TypeError("fetch failed");
      return new Response(JSON.stringify({ message: "Moved Permanently", url: "https://api.github.com/repositories/9" }),
      { status: 301, headers: { location: "https://api.github.com/repositories/9" } });
    };
    await expect(new GitHubClient(undefined, moved).get("/repos/acme/app")).rejects.toThrow(/acme\/app.*(moved|renamed|transferred)/i);
  });
  it("does not follow arbitrary URLs or read paths outside the selected repository", async () => {
    const client = new GitHubClient("token", github());
    await expect(client.get("https://evil.example/steal")).rejects.toThrow("unsupported");
    await expect(client.readFile("acme/app", pr().head_sha, "../secrets")).rejects.toThrow("invalid repository path");
  });
});
