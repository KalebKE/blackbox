import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { paths } from "../../lib/config";
import { hasFlag, printJson } from "../args";

/**
 * Wire the agent-lifecycle hooks into Claude Code and Codex.
 *
 *   blackbox hooks status                what is installed right now
 *   blackbox hooks print [--provider X]  the JSON, to paste yourself
 *   blackbox hooks install               merge into the harness configs
 *   blackbox hooks uninstall             remove blackbox's entries again
 *
 * Blackbox otherwise never touches another tool's configuration, and this
 * command is the one deliberate exception — so it behaves like a guest:
 *
 *  - it OWNS only entries whose command mentions `blackbox_hook.py`, found by
 *    marker rather than by position, so uninstall can never take somebody
 *    else's hook with it;
 *  - hook events hold a LIST of groups, so it appends to that list. The
 *    operator's other bridges (pixel-office, rtk) keep firing on the same
 *    events, untouched and in their original order;
 *  - it backs the file up before writing, and refuses outright to rewrite a
 *    config it could not parse;
 *  - it copies the emitter to ~/.local/share/blackbox/ first, so moving or
 *    deleting the repo cannot leave the harness invoking a missing script.
 *
 * `--dry-run` reports what would change and writes nothing.
 */

/** Every hook event blackbox listens to. Claude has one more than Codex. */
export const CLAUDE_EVENTS = [
  "SessionStart",
  "SessionEnd",
  "UserPromptSubmit",
  "PreToolUse",
  "PermissionRequest",
  "PostToolUse",
  "PostToolUseFailure",
  "Stop",
  "SubagentStart",
  "SubagentStop",
] as const;

export const CODEX_EVENTS = CLAUDE_EVENTS.filter((e) => e !== "PostToolUseFailure");

/** The substring that identifies an entry as ours. */
const MARKER = "blackbox_hook.py";

/**
 * One second, and the emitter is fail-open besides. A telemetry hook that can
 * stall the agent loop is worse than no telemetry.
 */
const TIMEOUT_SECONDS = 1;

type Provider = "claude" | "codex";

interface HookEntry {
  type: string;
  command: string;
  timeout?: number;
}
interface HookGroup {
  matcher?: string;
  hooks?: HookEntry[];
}
type HookDoc = Record<string, unknown> & { hooks?: Record<string, HookGroup[]> };

export function ownsCommand(command: string): boolean {
  return command.includes(MARKER);
}

/** Where the emitter is copied to, decoupled from the repo's location. */
export function installedEmitterPath(): string {
  return path.join(os.homedir(), ".local", "share", "blackbox", "blackbox_hook.py");
}

function sourceEmitterPath(): string {
  // dist/cli/commands/hooks.js and src/cli/commands/hooks.ts are both three
  // levels under the package root.
  return path.join(process.env.BLACKBOX_PACKAGE_ROOT ?? path.resolve(__dirname, "..", "..", ".."), "hooks", "blackbox_hook.py");
}

export function claudeSettingsPath(): string {
  return path.join(os.homedir(), ".claude", "settings.json");
}

export function codexHooksPath(): string {
  return path.join(os.homedir(), ".codex", "hooks.json");
}

export function hookCommand(provider: Provider, emitter: string): string {
  return `/usr/bin/env python3 '${emitter}' --provider ${provider} --out '${paths.agentEvents()}'`;
}

function group(provider: Provider, emitter: string): HookGroup {
  return {
    hooks: [{ type: "command", command: hookCommand(provider, emitter), timeout: TIMEOUT_SECONDS }],
  };
}

function isOurs(g: HookGroup): boolean {
  return (g.hooks ?? []).some((h) => typeof h.command === "string" && ownsCommand(h.command));
}

function readDoc(file: string): HookDoc {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return {}; // not created yet — the normal first-install state
  }
  if (raw.trim() === "") return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("not a JSON object");
    }
    return parsed as HookDoc;
  } catch (e) {
    // Never rewrite a config we do not understand: the operator's whole
    // harness configuration lives in this file.
    throw new Error(`refusing to edit ${file}: could not parse it (${String(e)})`);
  }
}

function writeDoc(file: string, doc: HookDoc): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) {
    fs.copyFileSync(file, `${file}.bak-${Date.now()}`);
  }
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\n");
  fs.renameSync(tmp, file); // atomic swap: never a half-written settings file
}

export interface InstallResult {
  file: string;
  added: number;
  updated: number;
  unchanged: number;
}

export function applyInstall(
  file: string,
  provider: Provider,
  events: readonly string[],
  emitter: string,
  dryRun = false,
): InstallResult {
  const doc = readDoc(file);
  const hooks = (doc.hooks ?? {}) as Record<string, HookGroup[]>;
  const want = group(provider, emitter);
  const wantJson = JSON.stringify(want);

  let added = 0;
  let updated = 0;
  let unchanged = 0;
  for (const event of events) {
    const list = Array.isArray(hooks[event]) ? hooks[event] : [];
    const mine = list.findIndex(isOurs);
    if (mine === -1) {
      list.push(want);
      added += 1;
    } else if (JSON.stringify(list[mine]) !== wantJson) {
      // Same slot, new command — the emitter path or the output path moved.
      list[mine] = want;
      updated += 1;
    } else {
      unchanged += 1;
    }
    hooks[event] = list;
  }

  if (!dryRun && (added > 0 || updated > 0)) {
    doc.hooks = hooks;
    writeDoc(file, doc);
  }
  return { file, added, updated, unchanged };
}

export interface UninstallResult {
  file: string;
  removed: number;
}

export function applyUninstall(file: string, dryRun = false): UninstallResult {
  if (!fs.existsSync(file)) return { file, removed: 0 };
  const doc = readDoc(file);
  const hooks = doc.hooks as Record<string, HookGroup[]> | undefined;
  if (!hooks) return { file, removed: 0 };

  let removed = 0;
  for (const [event, list] of Object.entries(hooks)) {
    if (!Array.isArray(list)) continue;
    const kept = list.filter((g) => !isOurs(g));
    removed += list.length - kept.length;
    if (kept.length === 0) delete hooks[event];
    else hooks[event] = kept;
  }
  // Leave no empty `hooks: {}` behind if we were the only tenant.
  if (Object.keys(hooks).length === 0) delete doc.hooks;

  if (!dryRun && removed > 0) writeDoc(file, doc);
  return { file, removed };
}

/** Copy the emitter out of the repo so the install survives a repo move. */
function deployEmitter(dryRun: boolean): string {
  const dest = installedEmitterPath();
  if (dryRun) return dest;
  const src = sourceEmitterPath();
  if (!fs.existsSync(src)) {
    throw new Error(`emitter not found at ${src} — run from a blackbox checkout`);
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  fs.chmodSync(dest, 0o755);
  return dest;
}

interface Target {
  provider: Provider;
  file: string;
  events: readonly string[];
}

function targets(only: string | null): Target[] {
  const all: Target[] = [
    { provider: "claude", file: claudeSettingsPath(), events: CLAUDE_EVENTS },
    { provider: "codex", file: codexHooksPath(), events: CODEX_EVENTS },
  ];
  return only ? all.filter((t) => t.provider === only) : all;
}

function statusOf(t: Target): { provider: string; file: string; installed: number; of: number } {
  let installed = 0;
  try {
    const hooks = (readDoc(t.file).hooks ?? {}) as Record<string, HookGroup[]>;
    for (const event of t.events) {
      if ((hooks[event] ?? []).some(isOurs)) installed += 1;
    }
  } catch {
    installed = -1; // unparseable config; report rather than crash
  }
  return { provider: t.provider, file: t.file, installed, of: t.events.length };
}

export async function run(argv: string[]): Promise<number> {
  const sub = argv.find((a) => !a.startsWith("-")) ?? "status";
  const json = hasFlag(argv, "--json");
  const dryRun = hasFlag(argv, "--dry-run");
  const i = argv.indexOf("--provider");
  const only = i >= 0 ? argv[i + 1] ?? null : null;
  if (only !== null && only !== "claude" && only !== "codex") {
    console.error("hooks: --provider must be claude or codex");
    return 1;
  }

  if (sub === "status") {
    const rows = targets(only).map(statusOf);
    if (json) {
      printJson({ events_file: paths.agentEvents(), emitter: installedEmitterPath(), targets: rows });
    } else {
      console.log(`events file: ${paths.agentEvents()}`);
      for (const r of rows) {
        const state =
          r.installed < 0 ? "unreadable config" : `${r.installed}/${r.of} hook events installed`;
        console.log(`  ${r.provider.padEnd(7)} ${state}  (${r.file})`);
      }
      if (rows.every((r) => r.installed === 0)) {
        console.log("\nnothing installed yet — `blackbox hooks install`");
      }
    }
    return 0;
  }

  if (sub === "print") {
    for (const t of targets(only)) {
      const hooks: Record<string, HookGroup[]> = {};
      for (const e of t.events) hooks[e] = [group(t.provider, installedEmitterPath())];
      console.log(`\n// ${t.file}`);
      console.log(JSON.stringify({ hooks }, null, 2));
    }
    return 0;
  }

  if (sub === "install") {
    try {
      const emitter = deployEmitter(dryRun);
      const results = targets(only).map((t) =>
        applyInstall(t.file, t.provider, t.events, emitter, dryRun),
      );
      if (json) printJson({ dry_run: dryRun, emitter, results });
      else {
        for (const r of results) {
          console.log(
            `${dryRun ? "would update" : "updated"} ${r.file}: +${r.added} added, ${r.updated} re-pointed, ${r.unchanged} already current`,
          );
        }
        console.log(
          dryRun
            ? "\ndry run — nothing written"
            // Measured: running sessions start emitting immediately — the
            // harness re-reads its hook config per event, so there is no
            // "restart your agents" step to warn about.
            : `\nemitter at ${emitter}; events append to ${paths.agentEvents()}\nrunning sessions begin emitting on their next tool call`,
        );
      }
      return 0;
    } catch (e) {
      console.error(`hooks install failed: ${String(e)}`);
      return 1;
    }
  }

  if (sub === "uninstall") {
    try {
      const results = targets(only).map((t) => applyUninstall(t.file, dryRun));
      if (json) printJson({ dry_run: dryRun, results });
      else {
        for (const r of results) {
          console.log(`${dryRun ? "would remove" : "removed"} ${r.removed} entr(ies) from ${r.file}`);
        }
        console.log("\nalready-collected events stay in the store; the file drop stops growing");
      }
      return 0;
    } catch (e) {
      console.error(`hooks uninstall failed: ${String(e)}`);
      return 1;
    }
  }

  console.error(`hooks: unknown subcommand '${sub}' (status|print|install|uninstall)`);
  return 1;
}
