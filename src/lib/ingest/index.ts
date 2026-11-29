import { teamMode } from "../team/config";
import { spawn } from "node:child_process";
import path from "node:path";
import { sourceEnabled } from "../config";
import { seedModelRates } from "../rates";
import { getOffset, withStore } from "../store";
import * as agentEvents from "./agent-events";
import * as antigravity from "./antigravity";
import * as claude from "./claude";
import * as codex from "./codex";
import * as gitDeliveries from "./git";
import * as litellm from "./litellm";
import * as lmstudio from "./lmstudio";
import * as sessionTags from "./session-tags";
import type { ScanSummary } from "./util";

/**
 * Session tags run first so later adapters pick up newly registered tags.
 * The dashboard starts this synchronous pipeline in a child process when stale.
 */
export const STALENESS_MS = 2 * 60 * 1000;

export function runAll(
  opts: { full?: boolean; fetch?: boolean; storePath?: string } = {},
): ScanSummary[] {
  if (teamMode()) return [];
  const scanners = [
    () => sessionTags.scan({ full: opts.full, storePath: opts.storePath }),
    () => agentEvents.scan({ full: opts.full, storePath: opts.storePath }),
    ...(sourceEnabled("claude")
      ? [() => claude.scan({ full: opts.full, storePath: opts.storePath })]
      : []),
    ...(sourceEnabled("codex")
      ? [() => codex.scan({ full: opts.full, storePath: opts.storePath })]
      : []),
    ...(sourceEnabled("antigravity")
      ? [() => antigravity.scan({ full: opts.full, storePath: opts.storePath })]
      : []),
    ...(sourceEnabled("litellm")
      ? [() => litellm.scan({ full: opts.full, storePath: opts.storePath })]
      : []),
    ...(sourceEnabled("lmstudio")
      ? [() => lmstudio.scan({ full: opts.full, storePath: opts.storePath })]
      : []),
    () =>
      gitDeliveries.scan({
        full: opts.full,
        fetch: opts.fetch,
        storePath: opts.storePath,
      }),
  ];
  // Rates first: pricing.yaml edits reach model_rates on the next pass,
  // not only on manual backfills.
  try {
    withStore((db) => seedModelRates(db), opts.storePath);
  } catch (e) {
    console.warn(`Blackbox rate seed failed: ${e}`);
  }
  const summaries: ScanSummary[] = [];
  for (const scan of scanners) {
    try {
      summaries.push(scan());
    } catch (e) {
      console.warn(`Blackbox ingest scanner failed: ${e}`);
    }
  }
  return summaries;
}

let bgScan: Promise<unknown> | null = null;

function spawnScanChild(): Promise<void> {
  return new Promise((resolve) => {
    const cli = path.join(process.cwd(), "bin", "blackbox.js");
    const child = spawn(process.execPath, [cli, "scan"], { stdio: "ignore" });
    child.on("exit", () => resolve());
    child.on("error", () => resolve());
  });
}

/**
 * Non-blocking refresh for the dashboard. When the store is stale, kick off
 * a scan in a detached child process (the CLI — runAll is synchronous and
 * would otherwise block the event loop for the whole pass) and return
 * immediately: the page renders as-of-last-scan and the next load picks up
 * the fresh pass. Single-flight per process; the latch is set before the
 * pass starts and cleared only when the child settles. Returns whether a scan was
 * started.
 */
export function startBackgroundScan(
  opts: { storePath?: string; spawner?: () => Promise<unknown> } = {},
): boolean {
  if (teamMode() || process.env.BLACKBOX_NO_INGEST === "1") return false;
  if (bgScan) return false;

  const last = lastScanAt(opts.storePath);
  if (last !== null && Date.now() - last < STALENESS_MS) return false;

  const spawner = opts.spawner ?? spawnScanChild;
  const pass = spawner().finally(() => {
    bgScan = null;
  });
  bgScan = pass;
  return true;
}

function lastScanAt(storePath?: string): number | null {
  try {
    return withStore((db) => {
      const stamps = [
        "session-tags",
        "agent-events",
        "claude",
        "codex",
        "antigravity",
        "litellm",
        "lmstudio",
        "git",
      ]
        .map((s) => getOffset(db, s, "last_scan_at"))
        .filter((v): v is string => typeof v === "string")
        .map((v) => Date.parse(v))
        .filter((t) => !Number.isNaN(t));
      return stamps.length > 0 ? Math.max(...stamps) : null;
    }, storePath);
  } catch {
    return null;
  }
}
