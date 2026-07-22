import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { tmpDir } from "../helpers/tmp";
import { clearCache, defaultTags, resolve } from "@/lib/tags";

let tmp: { dir: string; cleanup: () => void };

beforeEach(() => {
  tmp = tmpDir("tags");
  clearCache();
  delete process.env.BLACKBOX_RULES;
});

afterEach(() => {
  tmp.cleanup();
  clearCache();
  delete process.env.BLACKBOX_RULES;
});

function writeRules(content: string): void {
  const p = path.join(tmp.dir, "rules.yaml");
  fs.writeFileSync(p, content);
  process.env.BLACKBOX_RULES = p;
  clearCache();
}

describe("defaults", () => {
  it("crew worktrees → skeleton-crew; oversight dirs → oversight; else interactive", () => {
    expect(
      defaultTags({ cwd: "/Users/k/.skeleton-crew/worktrees/billfold/bf1-implementing" }),
    ).toEqual(["skeleton-crew"]);
    expect(defaultTags({ cwd: "/Users/k/.skeleton-crew/agents/captain" })).toEqual(["oversight"]);
    expect(defaultTags({ source: "claude", cwd: "/Users/k/Projects/foo" })).toEqual([
      "interactive",
    ]);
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
