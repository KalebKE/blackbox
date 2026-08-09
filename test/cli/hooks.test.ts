import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { tmpDir } from "../helpers/tmp";
import { CLAUDE_EVENTS, CODEX_EVENTS, applyInstall, applyUninstall, ownsCommand } from "@/cli/commands/hooks";

let tmp: { dir: string; cleanup: () => void };
let claudeSettings: string;
let codexHooks: string;

/**
 * The operator's real settings.json carries OTHER people's hooks — an
 * `rtk hook claude` matcher group and pixel-office's ambient-UI bridge live
 * on the very events blackbox wants. Every test here is ultimately about one
 * promise: install and uninstall touch blackbox's own entries and nothing
 * else, ever.
 */
const FOREIGN = {
  hooks: {
    PreToolUse: [
      { matcher: "Bash", hooks: [{ type: "command", command: "rtk hook claude" }] },
      {
        hooks: [
          {
            type: "command",
            command:
              "/usr/bin/env python3 '/Users/x/.local/share/pixel-office/pixel_office_hook.py' --provider claude --host 127.0.0.1 --port 9997",
            timeout: 1,
          },
        ],
      },
    ],
    Stop: [{ hooks: [{ type: "command", command: "rtk hook claude" }] }],
  },
  model: "opus",
  permissions: { allow: ["Bash(git:*)"] },
};

beforeEach(() => {
  tmp = tmpDir("hooks-cli");
  claudeSettings = path.join(tmp.dir, "settings.json");
  codexHooks = path.join(tmp.dir, "codex-hooks.json");
});

afterEach(() => {
  vi.unstubAllGlobals();
  tmp.cleanup();
});

const EMITTER = "/Users/x/.local/share/blackbox/blackbox_hook.py";

function read(p: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(p, "utf8")) as Record<string, unknown>;
}

function groups(doc: Record<string, unknown>, event: string): Record<string, unknown>[] {
  const hooks = doc.hooks as Record<string, Record<string, unknown>[]> | undefined;
  return hooks?.[event] ?? [];
}

describe("applyInstall", () => {
  it("adds a blackbox group to every event without disturbing foreign ones", () => {
    fs.writeFileSync(claudeSettings, JSON.stringify(FOREIGN, null, 2));
    applyInstall(claudeSettings, "claude", CLAUDE_EVENTS, EMITTER);

    const doc = read(claudeSettings);
    // Foreign entries survive verbatim, in place.
    const pre = groups(doc, "PreToolUse");
    expect(pre).toHaveLength(3);
    expect(pre[0]).toEqual(FOREIGN.hooks.PreToolUse[0]);
    expect(pre[1]).toEqual(FOREIGN.hooks.PreToolUse[1]);
    expect(JSON.stringify(pre[2])).toContain("blackbox_hook.py");
    // Unrelated settings are untouched.
    expect(doc.model).toBe("opus");
    expect(doc.permissions).toEqual(FOREIGN.permissions);
    // Every event blackbox wants now has exactly one blackbox group.
    for (const e of CLAUDE_EVENTS) {
      expect(groups(doc, e).filter((g) => ownsCommand(JSON.stringify(g)))).toHaveLength(1);
    }
  });

  it("is idempotent — a second install adds nothing", () => {
    fs.writeFileSync(claudeSettings, JSON.stringify(FOREIGN, null, 2));
    applyInstall(claudeSettings, "claude", CLAUDE_EVENTS, EMITTER);
    const after1 = fs.readFileSync(claudeSettings, "utf8");
    const res = applyInstall(claudeSettings, "claude", CLAUDE_EVENTS, EMITTER);
    expect(res.added).toBe(0);
    expect(fs.readFileSync(claudeSettings, "utf8")).toBe(after1);
  });

  it("re-points an existing blackbox group when the emitter path changed", () => {
    fs.writeFileSync(claudeSettings, "{}");
    applyInstall(claudeSettings, "claude", CLAUDE_EVENTS, "/old/path/blackbox_hook.py");
    const res = applyInstall(claudeSettings, "claude", CLAUDE_EVENTS, EMITTER);
    expect(res.updated).toBeGreaterThan(0);
    const doc = read(claudeSettings);
    expect(JSON.stringify(doc)).not.toContain("/old/path");
    for (const e of CLAUDE_EVENTS) {
      expect(groups(doc, e).filter((g) => ownsCommand(JSON.stringify(g)))).toHaveLength(1);
    }
  });

  it("creates a settings file that does not exist yet", () => {
    const fresh = path.join(tmp.dir, "nested", "settings.json");
    applyInstall(fresh, "claude", CLAUDE_EVENTS, EMITTER);
    expect(groups(read(fresh), "Stop")).toHaveLength(1);
  });

  it("backs up the previous file before rewriting it", () => {
    fs.writeFileSync(claudeSettings, JSON.stringify(FOREIGN, null, 2));
    applyInstall(claudeSettings, "claude", CLAUDE_EVENTS, EMITTER);
    const backups = fs.readdirSync(tmp.dir).filter((f) => f.startsWith("settings.json.bak"));
    expect(backups).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(path.join(tmp.dir, backups[0]), "utf8"))).toEqual(FOREIGN);
  });

  it("refuses to touch a settings file it cannot parse", () => {
    fs.writeFileSync(claudeSettings, "{ definitely not json");
    expect(() => applyInstall(claudeSettings, "claude", CLAUDE_EVENTS, EMITTER)).toThrow(/parse/i);
    expect(fs.readFileSync(claudeSettings, "utf8")).toBe("{ definitely not json");
  });

  it("writes codex hooks with its own provider flag and event set", () => {
    applyInstall(codexHooks, "codex", CODEX_EVENTS, EMITTER);
    const doc = read(codexHooks);
    expect(JSON.stringify(doc)).toContain("--provider codex");
    // Codex has no PostToolUseFailure hook to register.
    expect(CODEX_EVENTS).not.toContain("PostToolUseFailure");
    expect(groups(doc, "PostToolUseFailure")).toHaveLength(0);
  });
});

describe("applyUninstall", () => {
  it("removes only blackbox groups and leaves the file otherwise identical", () => {
    fs.writeFileSync(claudeSettings, JSON.stringify(FOREIGN, null, 2));
    const before = read(claudeSettings);
    applyInstall(claudeSettings, "claude", CLAUDE_EVENTS, EMITTER);
    const res = applyUninstall(claudeSettings);
    expect(res.removed).toBe(CLAUDE_EVENTS.length);
    expect(read(claudeSettings)).toEqual(before);
  });

  it("drops an event key that blackbox created and emptied", () => {
    fs.writeFileSync(claudeSettings, JSON.stringify({ model: "opus" }, null, 2));
    applyInstall(claudeSettings, "claude", CLAUDE_EVENTS, EMITTER);
    applyUninstall(claudeSettings);
    // No orphan `hooks: { Stop: [] }` litter left behind.
    expect(read(claudeSettings)).toEqual({ model: "opus" });
  });

  it("is a no-op on a file with no blackbox entries", () => {
    fs.writeFileSync(claudeSettings, JSON.stringify(FOREIGN, null, 2));
    expect(applyUninstall(claudeSettings).removed).toBe(0);
    expect(read(claudeSettings)).toEqual(FOREIGN);
  });

  it("shrugs at a missing file", () => {
    expect(applyUninstall(path.join(tmp.dir, "nope.json")).removed).toBe(0);
  });
});

describe("ownsCommand", () => {
  it("claims blackbox's emitter and nothing else", () => {
    expect(ownsCommand("python3 /x/blackbox_hook.py --provider claude")).toBe(true);
    expect(ownsCommand("python3 /x/pixel_office_hook.py --provider claude")).toBe(false);
    expect(ownsCommand("rtk hook claude")).toBe(false);
  });
});
