import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { tmpDir } from "../helpers/tmp";
import { clearCache, defaultTags, resolve } from "@/lib/tags";
import { clearRepoTagCache } from "@/lib/repo-tags";
import { clearCrewWiCache } from "@/lib/ingest/crew-merges";
import { createFixtureDb, insertEvent, insertTerminal } from "../helpers/fixture-db";
import { clearConfigCache } from "@/lib/config";
import { clearWorkflowCache } from "@/lib/crew-workflows";

let tmp: { dir: string; cleanup: () => void };

// Pinned-nonexistent defaults from vitest.setup — restore, never delete
// (deleting would fall through to the developer's real ~/.blackbox files).
const NO_EVENTS_DB = process.env.BLACKBOX_EVENTS_DB;
const NO_LEGACY_EVENTS_DB = process.env.BLACKBOX_LEGACY_EVENTS_DB;
const NO_RULES = process.env.BLACKBOX_RULES;
const NO_REPOS = process.env.BLACKBOX_REPOS;
const NO_CONFIG = process.env.BLACKBOX_CONFIG;

function resetEnv(): void {
  process.env.BLACKBOX_RULES = NO_RULES;
  process.env.BLACKBOX_REPOS = NO_REPOS;
  process.env.BLACKBOX_EVENTS_DB = NO_EVENTS_DB;
  process.env.BLACKBOX_LEGACY_EVENTS_DB = NO_LEGACY_EVENTS_DB;
  process.env.BLACKBOX_CONFIG = NO_CONFIG;
  clearConfigCache();
  clearWorkflowCache();
}

beforeEach(() => {
  tmp = tmpDir("tags");
  clearCache();
  clearRepoTagCache();
  clearCrewWiCache();
  resetEnv();
});

afterEach(() => {
  tmp.cleanup();
  clearCache();
  clearRepoTagCache();
  clearCrewWiCache();
  resetEnv();
});

function writeRules(content: string): void {
  const p = path.join(tmp.dir, "rules.yaml");
  fs.writeFileSync(p, content);
  process.env.BLACKBOX_RULES = p;
  clearCache();
}

function writeRepos(content: string): void {
  const p = path.join(tmp.dir, "repos.yaml");
  fs.writeFileSync(p, content);
  process.env.BLACKBOX_REPOS = p;
  clearRepoTagCache();
}

describe("defaults (two-sided buckets: mode + repo)", () => {
  it("crew worktrees → skeleton-crew + aliased repo tag", () => {
    writeRepos("tag_aliases:\n  billfold: billfold-backend\n");
    expect(
      defaultTags({ cwd: "/Users/k/.skeleton-crew/worktrees/billfold/bf1-implementing" }),
    ).toEqual(["skeleton-crew", "billfold-backend"]);
    expect(
      defaultTags({ cwd: "/Users/k/.skeleton-crew/worktrees/tracklite/t1-auto-grooming" }),
    ).toEqual(["skeleton-crew", "tracklite"]);
    expect(defaultTags({ cwd: "/Users/k/.skeleton-crew/agents/captain" })).toEqual(["oversight"]);
  });

  it("interactive cwd inside a git repo → interactive + lowercase repo tag", () => {
    const repo = path.join(tmp.dir, "TrackLite");
    fs.mkdirSync(repo);
    execFileSync("git", ["-C", repo, "init", "-q"]);
    const sub = path.join(repo, "src");
    fs.mkdirSync(sub);

    expect(defaultTags({ source: "claude", cwd: sub })).toEqual(["interactive", "tracklite"]);
    // Not a repo → mode tag only.
    expect(defaultTags({ source: "claude", cwd: tmp.dir })).toEqual(["interactive"]);
  });

  it("legacy crew worktree WIs resolve their repo via the legacy events.db (dirs interleave repos)", () => {
    writeRepos("tag_aliases:\n  obd2: obd2-android\n");
    const events = createFixtureDb(tmp.dir);
    insertEvent(events, {
      work_item_id: "tqi5v1-auto",
      repo_id: "tracqi-ios",
      event_type: "session_started",
    });
    insertEvent(events, {
      work_item_id: "obd99v1-auto",
      repo_id: "obd2-android",
      event_type: "session_started",
    });
    process.env.BLACKBOX_LEGACY_EVENTS_DB = events;
    clearCrewWiCache();

    // Same OBD2/ dir, different repos — the legacy store disambiguates.
    expect(
      defaultTags({ cwd: "/u/.skeleton-crew/worktrees/OBD2/tqi5v1-auto-local_review" }),
    ).toEqual(["skeleton-crew", "tracqi-ios"]);
    expect(
      defaultTags({ cwd: "/u/.skeleton-crew/worktrees/OBD2/obd99v1-auto-implementing" }),
    ).toEqual(["skeleton-crew", "obd2-android"]);
    // Unknown WI in the OBD2 dir → dir-alias last resort.
    expect(
      defaultTags({ cwd: "/u/.skeleton-crew/worktrees/OBD2/mystery-thing" }),
    ).toEqual(["skeleton-crew", "obd2-android"]);
  });

  it("desktop workflow workspaces resolve mode + repo from the desktop store's terminals", () => {
    writeRepos("tag_aliases:\n  billfold: billfold-backend\n");
    const desk = path.join(tmp.dir, "Skeleton Crew");
    fs.mkdirSync(desk);
    const cfg = path.join(tmp.dir, "config.yaml");
    fs.writeFileSync(cfg, `integrations:\n  skeleton_crew:\n    desktop_root: ${desk}\n`);
    process.env.BLACKBOX_CONFIG = cfg;
    clearConfigCache();
    const events = createFixtureDb(desk);
    process.env.BLACKBOX_EVENTS_DB = events;
    // billFold/ holds both the backend and the iOS checkouts: only the
    // terminal record knows which repo a workspace belongs to.
    const ios = path.join(desk, "worktrees", "billFold", "workflow-ios");
    const task = path.join(desk, "worktrees", "billFold", "task-1");
    insertTerminal(events, { id: "a", kind: "workflow_agent", run_id: "run-1", repo_id: "billfold-ios", workspace_path: ios });
    insertTerminal(events, { id: "b", kind: "agent", role: "captain", repo_id: "billfold-ios", workspace_path: task });
    clearWorkflowCache();

    expect(defaultTags({ source: "claude", cwd: path.join(ios, "billFold") })).toEqual(["skeleton-crew", "billfold-ios"]);
    expect(defaultTags({ source: "claude", cwd: task })).toEqual(["oversight"]);
    // Unrecorded workspace: dir alias as the last resort.
    expect(
      defaultTags({ source: "codex", cwd: path.join(desk, "worktrees", "billFold", "workflow-new") }),
    ).toEqual(["skeleton-crew", "billfold-backend"]);
  });

  it("linked worktrees inherit the PRIMARY repo's tag", () => {
    const repo = path.join(tmp.dir, "TrackLite");
    fs.mkdirSync(repo);
    execFileSync("git", ["-C", repo, "init", "-q"], { stdio: "ignore" });
    fs.writeFileSync(path.join(repo, "a.txt"), "x");
    execFileSync("git", ["-C", repo, "add", "."], { stdio: "ignore" });
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "init"], {
      stdio: "ignore",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@t",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@t",
      },
    });
    const wt = path.join(tmp.dir, "perf-followup");
    execFileSync("git", ["-C", repo, "worktree", "add", "-q", wt, "-b", "wt-branch"], {
      stdio: "ignore",
    });
    const wtSub = path.join(wt, "src");
    fs.mkdirSync(wtSub);

    expect(defaultTags({ source: "claude", cwd: wtSub })).toEqual(["interactive", "tracklite"]);
  });

  it("repos.yaml names + tag_aliases feed the canonical tags", () => {
    const repo = path.join(tmp.dir, "OBD2");
    fs.mkdirSync(repo);
    execFileSync("git", ["-C", repo, "init", "-q"]);

    const reposYaml = path.join(tmp.dir, "repos.yaml");
    fs.writeFileSync(
      reposYaml,
      `names:\n  ${repo}: obd2-android\ntag_aliases:\n  legacyid: obd2-android\n`,
    );
    process.env.BLACKBOX_REPOS = reposYaml;
    clearRepoTagCache();

    expect(defaultTags({ cwd: repo })).toEqual(["interactive", "obd2-android"]);
    expect(
      defaultTags({ cwd: "/u/.skeleton-crew/worktrees/legacyid/x-auto-impl" }),
    ).toEqual(["skeleton-crew", "obd2-android"]);
  });

  it("no-cwd sources default to the source name", () => {
    expect(defaultTags({ source: "litellm" })).toEqual(["litellm"]);
    expect(defaultTags({ source: "lmstudio" })).toEqual(["lmstudio"]);
    expect(defaultTags({ source: "codex", cwd: null })).toEqual(["interactive"]);
  });

  it("Antigravity conversations carry a workspace: interactive + repo, like the other harnesses", () => {
    const repo = path.join(tmp.dir, "Pitwall");
    fs.mkdirSync(repo);
    execFileSync("git", ["-C", repo, "init", "-q"]);
    expect(defaultTags({ source: "antigravity", cwd: repo })).toEqual(["interactive", "pitwall"]);
    expect(defaultTags({ source: "antigravity", cwd: null })).toEqual(["interactive"]);
  });
});

describe("rules", () => {
  it("first matching rule wins; conditions AND; globs on cwd/model", () => {
    writeRules(`
- match: {cwd_glob: "*/.skeleton-crew/worktrees/*"}
  tags: [crew-custom]
- match: {model: "gemini-*"}
  tags: [lmstudio]
- match: {source: codex, project: billFold}
  tags: [interactive, billfold]
`);

    expect(
      resolve({ cwd: "/u/.skeleton-crew/worktrees/x/y", model: "gemini-2.5-flash" }),
    ).toEqual(["crew-custom"]);
    expect(resolve({ model: "gemini-2.5-flash", source: "litellm" })).toEqual(["lmstudio"]);
    expect(resolve({ source: "codex", project: "billFold" })).toEqual([
      "interactive",
      "billfold",
    ]);
    // AND semantics: partial match falls through to defaults
    expect(resolve({ source: "codex", project: "other", cwd: "/p" })).toEqual(["interactive"]);
  });

  it("session tags beat rules beat defaults", () => {
    writeRules(`
- match: {model: "gemini-*"}
  tags: [lmstudio]
`);
    expect(resolve({ model: "gemini-2.5-flash" }, ["oncall"])).toEqual(["oncall"]);
    expect(resolve({ model: "gemini-2.5-flash" }, [])).toEqual(["lmstudio"]);
  });

  it("unknown match keys fail closed; unparseable file falls back to defaults", () => {
    writeRules(`
- match: {hostname: "mybox"}
  tags: [never]
`);
    expect(resolve({ source: "litellm" })).toEqual(["litellm"]);

    writeRules("not: [valid: yaml: list");
    expect(resolve({ source: "litellm" })).toEqual(["litellm"]);
  });

  it("re-reads on mtime change", async () => {
    writeRules(`
- match: {model: "gemini-*"}
  tags: [one]
`);
    expect(resolve({ model: "gemini-x" })).toEqual(["one"]);

    // Ensure mtime differs across filesystems with coarse timestamps.
    await new Promise((r) => setTimeout(r, 20));
    const p = process.env.BLACKBOX_RULES!;
    fs.writeFileSync(p, `- match: {model: "gemini-*"}\n  tags: [two]\n`);
    fs.utimesSync(p, new Date(), new Date(Date.now() + 5000));
    expect(resolve({ model: "gemini-x" })).toEqual(["two"]);
  });
});
