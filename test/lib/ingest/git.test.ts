import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { tmpDir } from "../../helpers/tmp";
import { crewManagedRoots, discoverRepos, scan } from "@/lib/ingest/git";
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
    expect(tags).toEqual(["proj"]);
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

  it("discovery: usage cwds → toplevels, tmp junk dropped, crew repos excluded", () => {
    const repoA = makeRepo("repo-a");
    commit(repoA, "a.ts", 10, "x");
    const repoCrew = makeRepo("crew-managed");
    commit(repoCrew, "c.ts", 10, "x");
    const sub = path.join(repoA, "nested/dir");
    fs.mkdirSync(sub, { recursive: true });

    const crewYaml = path.join(tmp.dir, "crew-config.yaml");
    fs.writeFileSync(crewYaml, `repos:\n  crew:\n    path: ${repoCrew}\n`);
    expect(crewManagedRoots(crewYaml).size).toBe(1);

    const db = openStore(store);
    insertUsageEvents(db, [
      { dedup_key: "d1", cwd: sub, ts: "2026-07-10T00:00:00Z" },
      { dedup_key: "d2", cwd: repoCrew, ts: "2026-07-10T00:00:00Z" },
      { dedup_key: "d3", cwd: "/private/tmp/scratch", ts: "2026-07-10T00:00:00Z" },
      { dedup_key: "d4", cwd: tmp.dir, ts: "2026-07-10T00:00:00Z" }, // not a repo
    ]);

    const found = discoverRepos(
      db,
      { include: [], exclude: [], since: null, authors: [] },
      crewYaml,
    );
    db.close();

    expect(found).toEqual([fs.realpathSync(repoA)]);
  });

  it("repos.yaml include forces a crew repo back in; exclude drops one", () => {
    const repoA = makeRepo("inc-a");
    commit(repoA, "a.ts", 10, "x");
    const repoB = makeRepo("inc-b");
    commit(repoB, "b.ts", 10, "x");

    const db = openStore(store);
    insertUsageEvents(db, [
      { dedup_key: "d1", cwd: repoA, ts: "2026-07-10T00:00:00Z" },
    ]);

    const found = discoverRepos(
      db,
      {
        include: [repoB],
        exclude: [repoA],
        since: null,
        authors: [],
      },
      path.join(tmp.dir, "no-crew.yaml"),
    );
    db.close();

    expect(found).toEqual([fs.realpathSync(repoB)]);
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
