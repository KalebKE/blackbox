import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { tmpDir } from "../../helpers/tmp";
import { clearConfigCache, loadConfig, pointsMode } from "@/lib/config";
import { run as init } from "@/cli/commands/init";

let tmp: { dir: string; cleanup: () => void };
const ENV = [
  "BLACKBOX_CONFIG",
  "BLACKBOX_CLAUDE_ROOT",
  "BLACKBOX_CODEX_ROOT",
  "BLACKBOX_ANTIGRAVITY_ROOT",
  "BLACKBOX_LITELLM_LOG",
  "BLACKBOX_LMSTUDIO_LOGS",
  "BLACKBOX_STORE_DB",
];
let saved: Record<string, string | undefined>;
let logs: string[];

beforeEach(() => {
  tmp = tmpDir("cli-init");
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  logs = [];
  vi.spyOn(console, "log").mockImplementation((...a) => {
    logs.push(a.join(" "));
  });
  vi.spyOn(console, "error").mockImplementation((...a) => {
    logs.push(a.join(" "));
  });

  process.env.BLACKBOX_CONFIG = path.join(tmp.dir, "config.yaml");
  // A claude root with one transcript; every other source absent.
  const claude = path.join(tmp.dir, "claude-projects", "proj");
  fs.mkdirSync(claude, { recursive: true });
  fs.writeFileSync(path.join(claude, "session.jsonl"), "{}\n");
  process.env.BLACKBOX_CLAUDE_ROOT = path.join(tmp.dir, "claude-projects");
  process.env.BLACKBOX_CODEX_ROOT = path.join(tmp.dir, "nope-codex");
  process.env.BLACKBOX_ANTIGRAVITY_ROOT = path.join(tmp.dir, "nope-antigravity");
  process.env.BLACKBOX_LITELLM_LOG = path.join(tmp.dir, "nope.jsonl");
  process.env.BLACKBOX_LMSTUDIO_LOGS = path.join(tmp.dir, "nope-lmstudio");
  process.env.BLACKBOX_STORE_DB = path.join(tmp.dir, "store.db");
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

describe("blackbox init", () => {
  it("detects sources, writes a config.yaml that round-trips through loadConfig", async () => {
    expect(await init([])).toBe(0);

    const cfgPath = path.join(tmp.dir, "config.yaml");
    expect(fs.existsSync(cfgPath)).toBe(true);
    clearConfigCache();
    const cfg = loadConfig();
    // Detected source stays enabled at its detected path; absent → disabled.
    expect(cfg.sources?.claude?.enabled).toBe(true);
    expect(cfg.sources?.claude?.root).toBe(path.join(tmp.dir, "claude-projects"));
    expect(cfg.sources?.codex?.enabled).toBe(false);
    expect(cfg.sources?.antigravity).toEqual({ root: path.join(tmp.dir, "nope-antigravity"), enabled: false });
    expect(cfg.sources?.lmstudio?.enabled).toBe(false);
    // No authors passed → filter left off.
    expect(cfg.repos?.authors ?? []).toEqual([]);
  });

  it("--json emits the detection report; --authors activates the filter", async () => {
    expect(await init(["--json", "--authors", "a@x, b@y"])).toBe(0);
    const report = JSON.parse(logs.join("\n")) as {
      ok: boolean;
      sources: Record<string, { exists: boolean; files: number }>;
      authors_active: string[];
      next_steps: string[];
    };
    expect(report.ok).toBe(true);
    expect(report.sources.claude).toMatchObject({ exists: true, files: 1 });
    expect(report.sources.codex.exists).toBe(false);
    expect(report.authors_active).toEqual(["a@x", "b@y"]);
    expect(report.next_steps.length).toBeGreaterThan(0);

    clearConfigCache();
    expect(loadConfig().repos?.authors).toEqual(["a@x", "b@y"]);
  });

  it("--points-mode round-trips through loadConfig; invalid value errors", async () => {
    expect(await init(["--points-mode", "vibes"])).toBe(1);
    expect(await init(["--points-mode", "constant"])).toBe(0);
    clearConfigCache();
    expect(pointsMode()).toBe("constant");
  });

  it("refuses to overwrite without --force", async () => {
    expect(await init([])).toBe(0);
    expect(await init([])).toBe(1);
    expect(await init(["--force"])).toBe(0);
  });
});
