import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tmpDir } from "../../helpers/tmp";
import { GitHubClient, type Fetcher } from "@/lib/deliveries/github";
import { saveSnapshot, snapshots } from "@/lib/deliveries/ledger";
import { checkSurvival } from "@/lib/deliveries/survival";
import { withStore } from "@/lib/store";
import { cfg, pr } from "./fixtures";

// Survival is read from a local git mirror of the delivery branch, once, after a PR's
// survival window has closed: a revert on the branch is a commit, and git can list commits
// without spending the GitHub API quota. Only the regression-labelled issue timeline still
// needs the API, and that is read once per PR.

let temp: ReturnType<typeof tmpDir>, store: string, origin: string, mirrors: string;

function git(cwd: string, args: string[], date?: string): string {
  return execFileSync("git", args, {
    cwd, encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com", ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}) },
  }).trim();
}
function commit(message: string, date: string): string {
  git(origin, ["commit", "--allow-empty", "-q", "-m", message], date);
  return git(origin, ["rev-parse", "HEAD"]);
}

let timelineCalls: string[];
function timeline(labelled: Record<number, { url: string; at: string }> = {}): Fetcher {
  return async url => {
    const p = new URL(String(url)).pathname;
    const m = p.match(/\/issues\/(\d+)\/timeline$/);
    if (!m) throw new Error(`unexpected GitHub resource ${p}`);
    timelineCalls.push(p);
    const hit = labelled[Number(m[1])];
    return Response.json(hit ? [{ event: "cross-referenced", created_at: hit.at,
      source: { issue: { html_url: hit.url, state: "open", labels: [{ name: "regression" }] } } }] : []);
  };
}

beforeEach(() => {
  temp = tmpDir("delivery-survival");
  store = path.join(temp.dir, "store.db");
  origin = path.join(temp.dir, "origin");
  mirrors = path.join(temp.dir, "mirrors");
  fs.mkdirSync(origin);
  git(origin, ["init", "-q", "-b", "main"]);
  timelineCalls = [];
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-10T12:00:00Z"));
});
afterEach(() => { vi.useRealTimers(); temp.cleanup(); });

const remote = () => origin;

describe("survival from a local git mirror", () => {
  it("finds a revert inside the window, ignores one after it, and reads each closed window once", async () => {
    const reverted = commit("Fix invalid cache lookup (#1)", "2026-11-01T00:00:00Z");
    const kept = commit("Add cache metrics (#2)", "2026-11-01T06:00:00Z");
    const revert = commit(`Revert "Fix invalid cache lookup (#1)"\n\nThis reverts commit ${reverted}.`, "2026-11-03T00:00:00Z");
    commit(`Revert "Add cache metrics (#2)"\n\nThis reverts commit ${kept}.`, "2026-11-09T00:00:00Z"); // after #2's window
    const recent = commit("Tune cache size (#3)", "2026-11-05T00:00:00Z");
    saveSnapshot(pr(1, { merge_sha: reverted, audit_complete: false }), store);
    saveSnapshot(pr(2, { merge_sha: kept, merged_at: "2026-11-01T06:00:00.000Z", audit_complete: false }), store);
    const open = pr(3, { merge_sha: recent, merged_at: "2026-11-05T00:00:00.000Z", audit_complete: false });
    saveSnapshot(open, store);
    const client = new GitHubClient(undefined, timeline({ 2: { url: "https://github.com/acme/app/issues/9", at: "2026-11-04T00:00:00Z" } }));

    const result = await checkSurvival("acme/app", { cfg, client, storePath: store, gitDir: mirrors, remote });

    expect(result.checked).toBe(2);
    const byNumber = new Map(withStore(snapshots, store).map(s => [s.number, s]));
    expect(byNumber.get(1)).toMatchObject({
      regression_refs: [`https://github.com/acme/app/commit/${revert}`],
      survival_observed_through: "2026-11-08T00:00:00.000Z", audit_complete: true,
    });
    // #2's own revert landed after its window closed; the labelled issue landed inside it.
    expect(byNumber.get(2)).toMatchObject({
      regression_refs: ["https://github.com/acme/app/issues/9"],
      survival_observed_through: "2026-11-08T06:00:00.000Z", audit_complete: true,
    });
    // #3's window is still open: untouched, and no timeline read for it.
    expect(byNumber.get(3)).toEqual(open);
    expect(timelineCalls.sort()).toEqual(["/repos/acme/app/issues/1/timeline", "/repos/acme/app/issues/2/timeline"]);

    timelineCalls = [];
    const again = await checkSurvival("acme/app", { cfg, client, storePath: store, gitDir: mirrors, remote });
    expect(again.checked).toBe(0);
    expect(timelineCalls).toEqual([]);
  });

  it("does nothing, not even a fetch, when no window has closed", async () => {
    const sha = commit("Fix (#1)", "2026-11-09T00:00:00Z");
    saveSnapshot(pr(1, { merge_sha: sha, merged_at: "2026-11-09T00:00:00.000Z", audit_complete: false }), store);
    const client = new GitHubClient(undefined, timeline());

    const result = await checkSurvival("acme/app", { cfg, client, storePath: store, gitDir: mirrors, remote });

    expect(result.checked).toBe(0);
    expect(fs.existsSync(mirrors)).toBe(false);
  });

  it("leaves a PR unobserved when its timeline cannot be read, and reports it", async () => {
    const sha = commit("Fix (#1)", "2026-11-01T00:00:00Z");
    saveSnapshot(pr(1, { merge_sha: sha, audit_complete: false }), store);
    const client = new GitHubClient(undefined, async () => new Response("rate limited", { status: 403 }));

    await expect(checkSurvival("acme/app", { cfg, client, storePath: store, gitDir: mirrors, remote })).rejects.toThrow("403");

    const saved = withStore(snapshots, store)[0];
    expect(saved.survival_observed_through).toBeUndefined();
    expect(saved.audit_complete).toBe(false);
  });

  it("skips PRs merged outside the delivery branch and PRs an old full audit already observed", async () => {
    const sha = commit("Fix (#1)", "2026-11-01T00:00:00Z");
    saveSnapshot(pr(1, { merge_sha: sha, base_branch: "release", audit_complete: false }), store);
    // Audited by the old per-poll path after its window closed (synced 11-10, window ended 11-08).
    saveSnapshot(pr(2, { merge_sha: sha, audit_complete: true, synced_at: "2026-11-10T00:00:00.000Z" }), store);
    const client = new GitHubClient(undefined, timeline());

    const result = await checkSurvival("acme/app", { cfg, client, storePath: store, gitDir: mirrors, remote });

    expect(result.checked).toBe(0);
    expect(timelineCalls).toEqual([]);
  });
  it("ignores the user's global git config: its URL rewrites and credential helpers never reach the mirror", async () => {
    const sha = commit("Fix (#1)", "2026-11-01T00:00:00Z");
    saveSnapshot(pr(1, { merge_sha: sha, audit_complete: false }), store);
    // A global insteadOf (like ~/.gitconfig's per-owner rewrites) that sends the remote nowhere.
    const global = path.join(temp.dir, "gitconfig");
    fs.writeFileSync(global, `[url "${path.join(temp.dir, "nowhere")}/"]\n\tinsteadOf = ${temp.dir}/\n`);
    const before = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = global;
    try {
      const result = await checkSurvival("acme/app", { cfg, client: new GitHubClient(undefined, timeline()), storePath: store, gitDir: mirrors, remote });
      expect(result.checked).toBe(1);
    } finally {
      if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = before;
    }
  });
  it("leaves PRs merged before sync_since alone, as collection does: history is not re-audited", async () => {
    const sha = commit("Fix (#1)", "2026-10-01T00:00:00Z");
    saveSnapshot(pr(1, { merge_sha: sha, merged_at: "2026-10-01T00:00:00.000Z", audit_complete: false }), store);
    const client = new GitHubClient(undefined, timeline());

    const result = await checkSurvival("acme/app", { cfg: { ...cfg, sync_since: "2026-10-15T00:00:00Z" }, client, storePath: store, gitDir: mirrors, remote });

    expect(result.checked).toBe(0);
    expect(timelineCalls).toEqual([]);
  });
});
