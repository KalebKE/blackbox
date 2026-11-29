import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { tmpDir } from "../helpers/tmp";
import {
  clearConfigCache,
  pointsMode,
  crew,
  judgeConfig,
  loadConfig,
  localAgents,
  modelAliases,
  paths,
  pointsSection,
  reposSection,
  resolvedConfig,
  shadowedLegacyFiles,
  sourceEnabled,
  tagRules,
} from "@/lib/config";

let tmp: { dir: string; cleanup: () => void };
const ENV_KEYS = [
  "BLACKBOX_CONFIG",
  "BLACKBOX_REPOS",
  "BLACKBOX_STORE_DB",
  "BLACKBOX_CLAUDE_ROOT",
  "BLACKBOX_ANTIGRAVITY_ROOT",
  "BLACKBOX_EVENTS_DB",
  "BLACKBOX_LEGACY_EVENTS_DB",
];
let saved: Record<string, string | undefined>;

function writeConfig(body: string): string {
  const p = path.join(tmp.dir, "config.yaml");
  fs.writeFileSync(p, body);
  process.env.BLACKBOX_CONFIG = p;
  clearConfigCache();
  return p;
}

beforeEach(() => {
  tmp = tmpDir("config");
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  clearConfigCache();
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  tmp.cleanup();
  clearConfigCache();
  vi.restoreAllMocks();
});

describe("loadConfig", () => {
  it("missing file is the normal state: empty config, no warning", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    process.env.BLACKBOX_CONFIG = path.join(tmp.dir, "nope.yaml");
    expect(loadConfig()).toEqual({});
    expect(warn).not.toHaveBeenCalled();
  });

  it("invalid YAML warns once and behaves as absent", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    writeConfig("sources: [not, a, map]\n");
    expect(loadConfig()).toEqual({});
    expect(loadConfig()).toEqual({});
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("unknown top-level keys pass through without failing validation", () => {
    writeConfig("future_section:\n  x: 1\nmodels:\n  aliases: {}\n");
    expect(loadConfig().models).toEqual({ aliases: {} });
  });
});

describe("path precedence: env > config > default", () => {
  it("config.yaml value wins over default, env wins over config", () => {
    writeConfig("store:\n  db: ~/custom/store.db\nsources:\n  claude:\n    root: /data/claude\n");
    expect(paths.storeDb()).toMatch(/\/custom\/store\.db$/);
    expect(paths.storeDb()).not.toContain("~");
    expect(paths.claudeRoot()).toBe("/data/claude");

    process.env.BLACKBOX_STORE_DB = "/env/wins.db";
    expect(paths.storeDb()).toBe("/env/wins.db");
  });

  it("the desktop profile drives events.db; the legacy root only its cwd fragments", () => {
    writeConfig(
      "integrations:\n  skeleton_crew:\n    desktop_root: /srv/Crew Desktop\n    root: /srv/.my-pipeline\n",
    );
    delete process.env.BLACKBOX_EVENTS_DB;
    delete process.env.BLACKBOX_LEGACY_EVENTS_DB;
    expect(paths.eventsDb()).toBe("/srv/Crew Desktop/events.db");
    expect(crew().desktopWorktrees).toBe("/srv/Crew Desktop/worktrees");
    expect(crew().desktopAgents).toBe("/srv/Crew Desktop/agents");
    expect(crew().worktreeFragment).toBe("/.my-pipeline/worktrees/");
    expect(crew().oversightFragments).toContain("/.my-pipeline/admiral");
    // The retired pipeline's store is opt-in history, never implied by root.
    expect(paths.legacyEventsDb()).toBeNull();
  });

  it("defaults events.db to the desktop server's profile, not the legacy store", () => {
    process.env.BLACKBOX_CONFIG = path.join(tmp.dir, "nope.yaml");
    clearConfigCache();
    delete process.env.BLACKBOX_EVENTS_DB;
    const expected =
      process.platform === "darwin"
        ? path.join(os.homedir(), "Library", "Application Support", "Skeleton Crew", "events.db")
        : path.join(os.homedir(), ".local", "state", "skeleton-crew", "events.db");
    expect(paths.eventsDb()).toBe(expected);
    process.env.BLACKBOX_EVENTS_DB = "/env/desktop.db";
    expect(paths.eventsDb()).toBe("/env/desktop.db");
  });

  it("legacy events.db comes from env, else config", () => {
    writeConfig("integrations:\n  skeleton_crew:\n    legacy_events_db: ~/old/events.db\n");
    delete process.env.BLACKBOX_LEGACY_EVENTS_DB;
    expect(paths.legacyEventsDb()).toBe(path.join(os.homedir(), "old", "events.db"));
    process.env.BLACKBOX_LEGACY_EVENTS_DB = "/env/legacy.db";
    expect(paths.legacyEventsDb()).toBe("/env/legacy.db");
  });

  it("default crew fragments preserve the original literals", () => {
    process.env.BLACKBOX_CONFIG = path.join(tmp.dir, "nope.yaml");
    clearConfigCache();
    expect(crew().worktreeFragment).toBe("/.skeleton-crew/worktrees/");
  });
});

describe("section-level legacy fallback", () => {
  function writeLegacyRepos(): void {
    const p = path.join(tmp.dir, "repos.yaml");
    fs.writeFileSync(
      p,
      "include: [~/legacy-repo]\nauthors: [legacy@x]\ntag_aliases:\n  BillFold: billfold-backend\nmodel_aliases:\n  '9b': qwen/qwen3.5-9b\n",
    );
    process.env.BLACKBOX_REPOS = p;
  }

  it("no config.yaml → legacy repos.yaml is read (repos + model aliases)", () => {
    process.env.BLACKBOX_CONFIG = path.join(tmp.dir, "nope.yaml");
    writeLegacyRepos();
    clearConfigCache();
    const r = reposSection();
    expect(r.include[0]).toMatch(/legacy-repo$/);
    expect(r.authors).toEqual(["legacy@x"]);
    expect(r.tagAliases).toEqual({ billfold: "billfold-backend" });
    expect(modelAliases()).toEqual({ "9b": "qwen/qwen3.5-9b" });
  });

  it("a repos: section shadows repos.yaml entirely; absent models: still falls back", () => {
    writeLegacyRepos();
    writeConfig("repos:\n  include: [/new/repo]\n");
    const r = reposSection();
    expect(r.include).toEqual(["/new/repo"]);
    expect(r.authors).toEqual([]); // NOT merged from legacy
    // models section absent → legacy model_aliases still apply
    expect(modelAliases()).toEqual({ "9b": "qwen/qwen3.5-9b" });
    expect(shadowedLegacyFiles()).toContain(process.env.BLACKBOX_REPOS);
  });

  it("an empty models: section shadows legacy model_aliases", () => {
    writeLegacyRepos();
    writeConfig("models:\n  aliases: {}\n");
    expect(modelAliases()).toEqual({});
  });
});

describe("localAgents", () => {
  it("defaults to lmstudio+ollama; config overrides; invalid names ignored", () => {
    process.env.BLACKBOX_CONFIG = path.join(tmp.dir, "nope.yaml");
    clearConfigCache();
    expect(localAgents()).toEqual(["lmstudio", "ollama"]);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    writeConfig("models:\n  local_agents: [vllm, \"bad'name\", my-box.local]\n");
    expect(localAgents()).toEqual(["vllm", "my-box.local"]);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe("tagRules / points / judge / sourceEnabled", () => {
  it("tags section present → rules returned; absent → null (legacy fallback signal)", () => {
    process.env.BLACKBOX_CONFIG = path.join(tmp.dir, "nope.yaml");
    clearConfigCache();
    expect(tagRules()).toBeNull();

    writeConfig("tags:\n  rules:\n    - match: {source: litellm}\n      tags: [proxy]\n");
    expect(tagRules()).toEqual([{ match: { source: "litellm" }, tags: ["proxy"] }]);
  });

  it("pointsMode: default estimate; valid values pass; invalid warns to estimate", () => {
    process.env.BLACKBOX_CONFIG = path.join(tmp.dir, "nope.yaml");
    clearConfigCache();
    expect(pointsMode()).toBe("estimate");

    writeConfig("points:\n  mode: constant\n");
    expect(pointsMode()).toBe("constant");

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    writeConfig("points:\n  mode: vibes\n");
    expect(pointsMode()).toBe("estimate");
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("points section round-trips raw; judge merges env over config over default", () => {
    writeConfig(
      "points:\n  max_bucket: 13\njudge:\n  url: http://judge:9\n  model: local-judge\n",
    );
    expect(pointsSection()).toEqual({ max_bucket: 13 });
    const j = judgeConfig();
    expect(j.url).toBe("http://judge:9");
    expect(j.model).toBe("local-judge");
  });

  it("antigravity root: env > sources.antigravity.root > ~/.gemini/antigravity-cli", () => {
    delete process.env.BLACKBOX_ANTIGRAVITY_ROOT;
    writeConfig("");
    expect(paths.antigravityRoot()).toBe(path.join(os.homedir(), ".gemini", "antigravity-cli"));
    writeConfig("sources:\n  antigravity:\n    root: ~/agy-state\n    enabled: false\n");
    expect(paths.antigravityRoot()).toBe(path.join(os.homedir(), "agy-state"));
    expect(sourceEnabled("antigravity")).toBe(false);
    process.env.BLACKBOX_ANTIGRAVITY_ROOT = "/env/agy";
    expect(paths.antigravityRoot()).toBe("/env/agy");
  });

  it("sources default enabled; config can disable one", () => {
    writeConfig("sources:\n  litellm:\n    enabled: false\n");
    expect(sourceEnabled("litellm")).toBe(false);
    expect(sourceEnabled("claude")).toBe(true);
  });
});

describe("resolvedConfig provenance", () => {
  it("labels env / config / default per key", () => {
    writeConfig("sources:\n  claude:\n    root: /data/claude\n");
    process.env.BLACKBOX_STORE_DB = "/env/store.db";
    const byKey = Object.fromEntries(resolvedConfig().map((r) => [r.key, r]));
    expect(byKey["store.db"]).toMatchObject({ source: "env", value: "/env/store.db" });
    expect(byKey["sources.claude.root"]).toMatchObject({ source: "config", value: "/data/claude" });
    expect(byKey["sources.codex.root"].source).toBe("default");
    expect(byKey["sources.antigravity.root"]).toBeDefined();
    expect(byKey["sources.antigravity.enabled"]).toMatchObject({ value: "true", source: "default" });
  });
});
