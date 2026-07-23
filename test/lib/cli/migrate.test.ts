import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { tmpDir } from "../../helpers/tmp";
import { clearConfigCache, loadConfig, modelAliases, reposSection, tagRules } from "@/lib/config";
import { run as config } from "@/cli/commands/config";

let tmp: { dir: string; cleanup: () => void };
const ENV = ["BLACKBOX_CONFIG", "BLACKBOX_REPOS", "BLACKBOX_RULES", "BLACKBOX_EVENTS_DB"];
let saved: Record<string, string | undefined>;

beforeEach(() => {
  tmp = tmpDir("cli-migrate");
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});

  process.env.BLACKBOX_CONFIG = path.join(tmp.dir, "config.yaml");
  const repos = path.join(tmp.dir, "repos.yaml");
  fs.writeFileSync(
    repos,
    [
      "include: [~/Projects/pinned]",
      "authors: [me@x]",
      "names:",
      "  ~/Projects/App: app-backend",
      "tag_aliases:",
      "  legacyid: app-backend",
      "model_aliases:",
      "  '9b': qwen/qwen3.5-9b",
    ].join("\n") + "\n",
  );
  process.env.BLACKBOX_REPOS = repos;
  const rules = path.join(tmp.dir, "rules.yaml");
  fs.writeFileSync(rules, "- match: {source: litellm}\n  tags: [proxy]\n");
  process.env.BLACKBOX_RULES = rules;
  // No crew events.db → ex-shipped aliases must NOT be seeded.
  process.env.BLACKBOX_EVENTS_DB = path.join(tmp.dir, "no-events.db");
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

describe("blackbox config migrate", () => {
  it("consolidates legacy files; result round-trips; legacy untouched", async () => {
    const legacyBefore = fs.readFileSync(process.env.BLACKBOX_REPOS!, "utf8");
    expect(await config(["migrate"])).toBe(0);

    clearConfigCache();
    const cfg = loadConfig();
    expect(cfg.repos).toBeDefined();
    const r = reposSection();
    expect(r.include[0]).toMatch(/Projects\/pinned$/);
    expect(r.authors).toEqual(["me@x"]);
    expect(r.tagAliases).toEqual({ legacyid: "app-backend" }); // no crew → no seeded aliases
    expect(modelAliases()).toEqual({ "9b": "qwen/qwen3.5-9b" });
    expect(tagRules()).toEqual([{ match: { source: "litellm" }, tags: ["proxy"] }]);
    // points intentionally NOT migrated (tune --write owns points.yaml)
    expect(cfg.points).toBeUndefined();

    expect(fs.readFileSync(process.env.BLACKBOX_REPOS!, "utf8")).toBe(legacyBefore);
  });

  it("seeds ex-shipped crew aliases only when events.db exists; refuses overwrite without --force", async () => {
    const events = path.join(tmp.dir, "events.db");
    fs.writeFileSync(events, ""); // presence is what's checked
    process.env.BLACKBOX_EVENTS_DB = events;
    clearConfigCache();

    expect(await config(["migrate"])).toBe(0);
    clearConfigCache();
    expect(reposSection().tagAliases).toEqual({
      billfold: "billfold-backend",
      obd2: "obd2-android",
      legacyid: "app-backend",
    });

    expect(await config(["migrate"])).toBe(1); // exists, no --force
    expect(await config(["migrate", "--force"])).toBe(0);
  });

  it("--dry-run prints without writing", async () => {
    expect(await config(["migrate", "--dry-run"])).toBe(0);
    expect(fs.existsSync(path.join(tmp.dir, "config.yaml"))).toBe(false);
  });
});
