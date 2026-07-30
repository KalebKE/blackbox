import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { tmpDir } from "../../helpers/tmp";
import { clearConfigCache } from "@/lib/config";
import { clearPointsCache } from "@/lib/points";
import { discoverRepos, scan } from "@/lib/ingest/git";
import { insertUsageEvents, openStore, withStore } from "@/lib/store";

let tmp: { dir: string; cleanup: () => void };
let store: string;

beforeEach(() => {
  tmp = tmpDir("git-scan");
  store = path.join(tmp.dir, "store.db");
});

afterEach(() => tmp.cleanup());

function sh(dir: string, args: string[], env: Record<string, string> = {}): string {
  return execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@blackbox.dev",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@blackbox.dev",
      ...env,
    },
  });
}

let commitClock = 0;

function makeRepo(name: string): string {
  const repo = path.join(tmp.dir, name);
  fs.mkdirSync(repo, { recursive: true });
  sh(repo, ["init", "-q", "-b", "main"]);
  return repo;
}

function commit(repo: string, file: string, lines: number, message: string): void {
  fs.writeFileSync(path.join(repo, file), Array.from({ length: lines }, (_, i) => `l${i}`).join("\n"));
  sh(repo, ["add", "."]);
  commitClock += 60;
  const date = new Date(Date.parse("2026-07-10T00:00:00Z") + commitClock * 1000).toISOString();
  sh(repo, ["commit", "-q", "-m", message], {
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_DATE: date,
  });
}

function workUnits(): { ref: string; points: number; m: string; project: string }[] {
  return withStore(
    (db) =>
      db
        .prepare(
          "SELECT ref, points, points_method AS m, project FROM work_units WHERE source='git' ORDER BY delivered_at",
        )
        .all() as { ref: string; points: number; m: string; project: string }[],
    store,
  );
}

describe("git scanner", () => {
  it("first-parent commits become pointed work units (diff heuristic + explicit override)", () => {
    const repo = makeRepo("proj");
    commit(repo, "a.ts", 20, "feat: small thing");
    commit(repo, "b.ts", 400, "feat: bigger thing");
    commit(repo, "c.ts", 5, "fix: override **5 SP** because reasons");

    const summary = scan({ storePath: store, repos: [repo], sinceFloor: "2026-07-01" });
    expect(summary.source).toBe("git");
    expect(summary.count).toBe(3);

    const units = workUnits();
    expect(units).toHaveLength(3);
    expect(units[0]).toMatchObject({ points: 1, m: "estimated", project: "proj" }); // 1 file, 20 lines
    expect(units[1]).toMatchObject({ points: 3, m: "estimated" }); // 400 lines
    expect(units[2]).toMatchObject({ points: 5, m: "explicit" }); // marker wins
    expect(units[0].ref).toMatch(/^proj@[0-9a-f]{12}$/);

    const tags = withStore(
      (db) =>
        (db
          .prepare(
            "SELECT DISTINCT tag FROM work_unit_tags wt JOIN work_units w ON w.id=wt.work_unit_id WHERE w.source='git'",
          )
          .all() as { tag: string }[]).map((t) => t.tag),
      store,
    );
    expect(tags.sort()).toEqual(["interactive", "proj"]);
  });

  it("branch merges count once (first-parent); rescan adds nothing", () => {
    const repo = makeRepo("merger");
    commit(repo, "base.ts", 10, "base");
    sh(repo, ["checkout", "-q", "-b", "feature"]);
    commit(repo, "f1.ts", 100, "feature work 1");
    commit(repo, "f2.ts", 100, "feature work 2");
    sh(repo, ["checkout", "-q", "main"]);
    commitClock += 60;
    const date = new Date(Date.parse("2026-07-10T00:00:00Z") + commitClock * 1000).toISOString();
    sh(repo, ["merge", "-q", "--no-ff", "-m", "Merge feature", "feature"], {
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
    });

    // First-parent line: base + merge commit = 2 units (feature commits fold
    // into the merge's first-parent diff).
    expect(scan({ storePath: store, repos: [repo], sinceFloor: "2026-07-01" }).count).toBe(2);

    const units = workUnits();
    expect(units).toHaveLength(2);
    // The merge's first-parent diff spans both feature files (200 lines → 2 SP).
    expect(units[1]).toMatchObject({ points: 2, m: "estimated" });

    // Rescan: cursor + upsert ⇒ nothing new.
    expect(scan({ storePath: store, repos: [repo], sinceFloor: "2026-07-01" }).count).toBe(0);
  });

  it("author filter skips other authors", () => {
    const repo = makeRepo("authored");
    commit(repo, "a.ts", 30, "mine");

    const reposYaml = path.join(tmp.dir, "repos.yaml");
    fs.writeFileSync(reposYaml, "authors: [nobody@else.dev]\n");
    expect(
      scan({
        storePath: store,
        repos: [repo],
        reposConfigPath: reposYaml,
        sinceFloor: "2026-07-01",
      }).count,
    ).toBe(0);

    fs.writeFileSync(reposYaml, "authors: [blackbox.dev]\n");
    expect(
      scan({
        storePath: store,
        repos: [repo],
        reposConfigPath: reposYaml,
        sinceFloor: "2026-07-01",
      }).count,
    ).toBe(1);
  });

  it("discovery: usage cwds → toplevels, tmp junk dropped, no repo excluded by ownership", () => {
    const repoA = makeRepo("repo-a");
    commit(repoA, "a.ts", 10, "x");
    const repoB = makeRepo("repo-b");
    commit(repoB, "c.ts", 10, "x");
    const sub = path.join(repoA, "nested/dir");
    fs.mkdirSync(sub, { recursive: true });

    const db = openStore(store);
    insertUsageEvents(db, [
      { dedup_key: "d1", cwd: sub, ts: "2026-07-10T00:00:00Z" },
      { dedup_key: "d2", cwd: repoB, ts: "2026-07-10T00:00:00Z" },
      { dedup_key: "d3", cwd: "/private/tmp/scratch", ts: "2026-07-10T00:00:00Z" },
      { dedup_key: "d4", cwd: tmp.dir, ts: "2026-07-10T00:00:00Z" }, // not a repo
    ]);

    const found = discoverRepos(db, { include: [], exclude: [], since: null, authors: [], names: new Map(), tagAliases: {} });
    db.close();

    expect(found.sort()).toEqual([fs.realpathSync(repoA), fs.realpathSync(repoB)].sort());
  });

  it("fetch + dual-ref: unpulled origin merges AND unpushed local commits both count once", () => {
    // "origin" repo with two commits.
    const origin = makeRepo("origin-repo");
    commit(origin, "a.ts", 20, "shared history");
    commit(origin, "b.ts", 30, "pushed before clone");

    // Clone it (local checkout), then origin advances WITHOUT a pull...
    const clone = path.join(tmp.dir, "clone-repo");
    sh(tmp.dir, ["clone", "-q", origin, clone]);
    commit(origin, "c.ts", 40, "merged remotely, never pulled");
    // ...and the clone advances locally WITHOUT a push.
    commit(clone, "d.ts", 50, "committed locally, never pushed");

    const summary = scan({
      storePath: store,
      repos: [clone],
      sinceFloor: "2026-07-01",
      fetch: true,
    });

    // shared(1) + pushed(1) + remote-only(1) + local-only(1) = 4 unique.
    expect(summary.count).toBe(4);
    expect(workUnits().map((u) => u.project)).toEqual([
      "clone-repo",
      "clone-repo",
      "clone-repo",
      "clone-repo",
    ]);

    // Without fetch, a fresh store still sees the remote-only commit via the
    // already-fetched origin ref from the clone+fetch above (dual-ref scan).
    expect(
      scan({ storePath: store, repos: [clone], sinceFloor: "2026-07-01" }).count,
    ).toBe(0); // rescan: cursor + upsert ⇒ nothing new
  });

  it("repos.yaml include forces a repo in; exclude drops one", () => {
    const repoA = makeRepo("inc-a");
    commit(repoA, "a.ts", 10, "x");
    const repoB = makeRepo("inc-b");
    commit(repoB, "b.ts", 10, "x");

    const db = openStore(store);
    insertUsageEvents(db, [
      { dedup_key: "d1", cwd: repoA, ts: "2026-07-10T00:00:00Z" },
    ]);

    const found = discoverRepos(db, {
      include: [repoB],
      exclude: [repoA],
      since: null,
      authors: [],
      names: new Map(),
      tagAliases: {},
    });
    db.close();

    expect(found).toEqual([fs.realpathSync(repoB)]);
  });

  it("names mapping disambiguates basename collisions", () => {
    const repo = makeRepo("OBD2");
    commit(repo, "a.kt", 30, "android work");

    const reposYaml = path.join(tmp.dir, "repos.yaml");
    fs.writeFileSync(reposYaml, `names:\n  ${repo}: obd2-android\n`);

    expect(
      scan({
        storePath: store,
        repos: [repo],
        reposConfigPath: reposYaml,
        sinceFloor: "2026-07-01",
      }).count,
    ).toBe(1);

    const units = workUnits();
    expect(units[0].project).toBe("obd2-android");
    expect(units[0].ref).toMatch(/^obd2-android@/);
  });

  it("linked worktrees are not discovered as repos (no history duplication)", () => {
    const repo = makeRepo("primary");
    commit(repo, "a.ts", 10, "x");
    const wt = path.join(tmp.dir, "wt-of-primary");
    sh(repo, ["worktree", "add", "-q", wt, "-b", "wt-branch"]);

    const db = openStore(store);
    insertUsageEvents(db, [
      { dedup_key: "w1", cwd: wt, ts: "2026-07-10T00:00:00Z" },
      { dedup_key: "w2", cwd: repo, ts: "2026-07-10T00:00:00Z" },
    ]);
    const found = discoverRepos(db, {
      include: [],
      exclude: [],
      since: null,
      authors: [],
      names: new Map(),
      tagAliases: {},
    });
    db.close();

    expect(found).toEqual([fs.realpathSync(repo)]);
  });

  it("task types + file lists are captured; fix commits stamp rework on earlier units", () => {
    const repo = makeRepo("reworked");
    commit(repo, "core.ts", 60, "feat: build the thing");
    commit(repo, "other.ts", 30, "docs(readme): unrelated");
    commit(repo, "core.ts", 10, "fix: the thing was broken");

    expect(scan({ storePath: store, repos: [repo], sinceFloor: "2026-07-01" }).count).toBe(3);

    const units = withStore(
      (db) =>
        db
          .prepare(
            "SELECT title, task_type AS tt, rework_ref AS rw, diff_stats_json AS d FROM work_units WHERE source='git' ORDER BY delivered_at",
          )
          .all() as { title: string; tt: string; rw: string | null; d: string }[],
      store,
    );

    expect(units.map((u) => u.tt)).toEqual(["feat", "docs", "fix"]);
    // The feat touched core.ts and got fixed within 7 days → reworked.
    expect(units[0].rw).toMatch(/^reworked@[0-9a-f]{12}$/);
    // The docs commit touched a different file → clean.
    expect(units[1].rw).toBeNull();
    expect(JSON.parse(units[0].d).files).toEqual(["core.ts"]);
  });

  it("rework respects the 7-day window and survives rescans", () => {
    const repo = makeRepo("windowed");
    // Commit at a controlled date, then a fix 10 days later — no stamp.
    fs.writeFileSync(path.join(repo, "a.ts"), "x");
    sh(repo, ["add", "."]);
    sh(repo, ["commit", "-q", "-m", "feat: old work"], {
      GIT_AUTHOR_DATE: "2026-07-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2026-07-01T00:00:00Z",
    });
    fs.writeFileSync(path.join(repo, "a.ts"), "y");
    sh(repo, ["add", "."]);
    sh(repo, ["commit", "-q", "-m", "fix: late fix"], {
      GIT_AUTHOR_DATE: "2026-07-11T00:00:00Z",
      GIT_COMMITTER_DATE: "2026-07-11T00:00:00Z",
    });

    scan({ storePath: store, repos: [repo], sinceFloor: "2026-06-01" });
    const rework = withStore(
      (db) =>
        (db
          .prepare(
            "SELECT rework_ref AS rw FROM work_units WHERE source='git' AND title LIKE 'feat%'",
          )
          .get() as { rw: string | null }).rw,
      store,
    );
    expect(rework).toBeNull(); // 10 days > window
  });

  it("empty-diff commits are skipped", () => {
    const repo = makeRepo("empty");
    commit(repo, "a.ts", 10, "real");
    commitClock += 60;
    sh(repo, ["commit", "-q", "--allow-empty", "-m", "empty ceremonial commit"], {
      GIT_AUTHOR_DATE: "2026-07-11T00:00:00Z",
      GIT_COMMITTER_DATE: "2026-07-11T00:00:00Z",
    });

    expect(scan({ storePath: store, repos: [repo], sinceFloor: "2026-07-01" }).count).toBe(1);
  });
});

describe("pointing policy modes", () => {
  const NO_CONFIG = process.env.BLACKBOX_CONFIG;

  afterEach(() => {
    process.env.BLACKBOX_CONFIG = NO_CONFIG;
    clearConfigCache();
    clearPointsCache();
  });

  function setMode(mode: string): void {
    const cfg = path.join(tmp.dir, "config.yaml");
    fs.writeFileSync(cfg, `points:\n  mode: ${mode}\n`);
    process.env.BLACKBOX_CONFIG = cfg;
    clearConfigCache();
    clearPointsCache();
  }

  it("constant: every delivery = 1 point unless an explicit marker wins", () => {
    setMode("constant");
    const repo = makeRepo("modes");
    commit(repo, "a.ts", 300, "feat: big refactor");
    commit(repo, "b.ts", 10, "feat: pointed anyway **5 SP**");

    expect(scan({ storePath: store, repos: [repo], sinceFloor: "2026-07-01" }).count).toBe(2);
    const methods = workUnits().map((u) => [u.points, u.m]);
    expect(methods).toContainEqual([1, "constant"]);
    expect(methods).toContainEqual([5, "explicit"]);
  });

  it("strict: unpointed deliveries land with 0 SP, method none", () => {
    setMode("strict");
    const repo = makeRepo("strictly");
    commit(repo, "a.ts", 300, "feat: unpointed work");

    expect(scan({ storePath: store, repos: [repo], sinceFloor: "2026-07-01" }).count).toBe(1);
    expect(workUnits()[0]).toMatchObject({ points: 0, m: "none" });
  });
});

describe("repo_events: rules-promoted markers", () => {
  it("a commit touching docs/agent-rules.md becomes a dated marker; rescan does not duplicate", () => {
    const repo = makeRepo("ratcheted");
    commit(repo, "a.ts", 20, "feat: normal work");
    fs.mkdirSync(path.join(repo, "docs"), { recursive: true });
    commit(repo, "docs/agent-rules.md", 10, "docs: promote agent rules");
    commit(repo, "b.ts", 30, "feat: later work");

    scan({ storePath: store, repos: [repo], sinceFloor: "2026-07-01" });
    scan({ storePath: store, repos: [repo], sinceFloor: "2026-07-01" });

    const events = withStore(
      (db) =>
        db
          .prepare("SELECT repo, kind, ref, at FROM repo_events ORDER BY at")
          .all() as { repo: string; kind: string; ref: string; at: string }[],
      store,
    );
    expect(events).toHaveLength(1);
    expect(events[0].repo).toBe("ratcheted");
    expect(events[0].kind).toBe("rules-promoted");
    expect(events[0].ref).toMatch(/^ratcheted@[0-9a-f]{12}$/);
    expect(events[0].at).toMatch(/^2026-07-10T/);
  });
});
