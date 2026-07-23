import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { tmpDir } from "../helpers/tmp";
import { clearCache, defaultTags, resolve } from "@/lib/tags";
import { clearRepoTagCache } from "@/lib/repo-tags";

let tmp: { dir: string; cleanup: () => void };

beforeEach(() => {
  tmp = tmpDir("tags");
  clearCache();
  clearRepoTagCache();
  delete process.env.BLACKBOX_RULES;
  delete process.env.BLACKBOX_REPOS;
});

afterEach(() => {
  tmp.cleanup();
  clearCache();
  clearRepoTagCache();
  delete process.env.BLACKBOX_RULES;
  delete process.env.BLACKBOX_REPOS;
});

function writeRules(content: string): void {
  const p = path.join(tmp.dir, "rules.yaml");
  fs.writeFileSync(p, content);
  process.env.BLACKBOX_RULES = p;
  clearCache();
}

describe("defaults (two-sided buckets: mode + repo)", () => {
  it("crew worktrees → skeleton-crew + aliased repo tag", () => {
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
