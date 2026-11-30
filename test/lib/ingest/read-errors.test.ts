import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { tmpDir } from "../../helpers/tmp";
import { clearConfigCache } from "@/lib/config";
import { clearPricingCache } from "@/lib/rates";
import { clearCache } from "@/lib/tags";
import { buildReport } from "@/cli/commands/doctor";
import * as agentEvents from "@/lib/ingest/agent-events";
import * as claude from "@/lib/ingest/claude";
import * as codex from "@/lib/ingest/codex";
import * as litellm from "@/lib/ingest/litellm";
import * as lmstudio from "@/lib/ingest/lmstudio";
import * as sessionTags from "@/lib/ingest/session-tags";
import type { ScanSummary } from "@/lib/ingest/util";

/**
 * A file a collector cannot read is lost usage. It must be logged and listed
 * by `blackbox doctor` — never dropped as if it were empty — and the record
 * must clear once the file reads again.
 */

const ENV = [
  "BLACKBOX_CONFIG",
  "BLACKBOX_STORE_DB",
  "BLACKBOX_CLAUDE_ROOT",
  "BLACKBOX_CODEX_ROOT",
  "BLACKBOX_LITELLM_LOG",
  "BLACKBOX_LMSTUDIO_LOGS",
  "BLACKBOX_PRICING",
];

let tmp: { dir: string; cleanup: () => void };
let store: string;
let saved: Record<string, string | undefined>;
let errors: string[];
const locked: string[] = [];

beforeEach(() => {
  tmp = tmpDir("read-errors");
  store = path.join(tmp.dir, "store.db");
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  process.env.BLACKBOX_CONFIG = path.join(tmp.dir, "config.yaml");
  process.env.BLACKBOX_STORE_DB = store;
  process.env.BLACKBOX_CLAUDE_ROOT = path.join(tmp.dir, "claude");
  process.env.BLACKBOX_CODEX_ROOT = path.join(tmp.dir, "codex");
  process.env.BLACKBOX_LITELLM_LOG = path.join(tmp.dir, "litellm.jsonl");
  process.env.BLACKBOX_LMSTUDIO_LOGS = path.join(tmp.dir, "lmstudio");
  const pricing = path.join(tmp.dir, "pricing.yaml");
  fs.writeFileSync(pricing, `last_verified: "${new Date().toISOString().slice(0, 10)}"\nmodels: {}\n`);
  process.env.BLACKBOX_PRICING = pricing;
  clearConfigCache();
  clearPricingCache();
  clearCache();
  errors = [];
  vi.spyOn(console, "error").mockImplementation((...a) => {
    errors.push(a.join(" "));
  });
});

afterEach(() => {
  for (const f of locked.splice(0)) fs.chmodSync(f, 0o644);
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  tmp.cleanup();
  clearConfigCache();
  clearPricingCache();
  clearCache();
  vi.restoreAllMocks();
});

function write(file: string, content: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

function lock(file: string): void {
  fs.chmodSync(file, 0o000);
  locked.push(file);
}

function unlock(file: string): void {
  fs.chmodSync(file, 0o644);
  locked.splice(locked.indexOf(file), 1);
}

const json = (o: object): string => JSON.stringify(o) + "\n";

interface Case {
  source: string;
  file: () => string;
  scan: () => ScanSummary;
}

const cases: Case[] = [
  {
    source: "codex",
    file: () =>
      write(
        path.join(tmp.dir, "codex", "2026/11/03", "rollout-2026-11-03T14-13-20-s1.jsonl"),
        json({ type: "session_meta", payload: { id: "s1", cwd: "/p/foo" } }) +
          json({ type: "turn_context", payload: { model: "gpt-5.6-sol" } }) +
          json({
            type: "event_msg",
            payload: {
              type: "token_count",
              info: { total_token_usage: { input_tokens: 10, output_tokens: 5 } },
            },
          }),
      ),
    scan: () => codex.scan({ root: path.join(tmp.dir, "codex"), storePath: store }),
  },
  {
    source: "claude",
    file: () =>
      write(
        path.join(tmp.dir, "claude", "p", "s1.jsonl"),
        json({
          type: "assistant",
          sessionId: "s1",
          requestId: "r1",
          message: { id: "m1", model: "claude-opus-4-8", usage: { input_tokens: 1, output_tokens: 2 } },
        }),
      ),
    scan: () => claude.scan({ root: path.join(tmp.dir, "claude"), storePath: store }),
  },
  {
    source: "litellm",
    file: () =>
      write(
        path.join(tmp.dir, "litellm.jsonl"),
        json({ model: "gemini-2.5-flash", litellm_call_id: "c1", input_tokens: 1 }),
      ),
    scan: () => litellm.scan({ path: path.join(tmp.dir, "litellm.jsonl"), storePath: store }),
  },
  {
    source: "agent-events",
    file: () =>
      write(
        path.join(tmp.dir, "agent-events.jsonl"),
        json({ v: 1, id: "e1", provider: "codex", session_id: "s1", event: "Stop", ts: "2026-11-20T10:00:00Z" }),
      ),
    scan: () => agentEvents.scan({ path: path.join(tmp.dir, "agent-events.jsonl"), storePath: store }),
  },
  {
    source: "session-tags",
    file: () =>
      write(
        path.join(tmp.dir, "session-tags.jsonl"),
        json({ source: "codex", session_id: "s1", tags: ["x"] }),
      ),
    scan: () => sessionTags.scan({ path: path.join(tmp.dir, "session-tags.jsonl"), storePath: store }),
  },
  {
    source: "lmstudio",
    file: () =>
      write(
        path.join(tmp.dir, "lmstudio", "2026-11", "2026-11-20.1.log"),
        [
          "[2026-11-20 09:21:48][INFO][gemma] Generated prediction: {",
          `  "id": "chatcmpl-1", "created": 1784789876, "model": "gemma",`,
          `  "usage": { "prompt_tokens": 10, "completion_tokens": 5 }`,
          "}",
          "[2026-11-20 09:21:50][INFO] done",
          "",
        ].join("\n"),
      ),
    scan: () => lmstudio.scan({ root: path.join(tmp.dir, "lmstudio"), storePath: store }),
  },
];

const root = typeof process.getuid === "function" && process.getuid() === 0;

describe.skipIf(root)("an unreadable file is reported, not skipped", () => {
  it.each(cases)("$source", ({ source, file, scan }) => {
    const f = file();
    lock(f);

    const blocked = scan();
    expect(blocked.read_errors).toBeGreaterThanOrEqual(1);
    expect(errors.some((e) => e.includes(source) && e.includes(f))).toBe(true);

    const report = buildReport();
    expect(report.read_errors).toEqual(
      expect.arrayContaining([expect.objectContaining({ source, file: f })]),
    );
    expect(report.problems.some((p) => p.includes(f))).toBe(true);

    unlock(f);
    const recovered = scan();
    expect(recovered.count).toBeGreaterThanOrEqual(1);
    expect(recovered.read_errors ?? 0).toBe(0);
    expect(buildReport().read_errors).toEqual([]);
  });
});
