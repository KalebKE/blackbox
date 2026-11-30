import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { tmpDir } from "../../helpers/tmp";
import { clearConfigCache } from "@/lib/config";
import { clearPricingCache } from "@/lib/rates";
import { buildReport, run as doctor } from "@/cli/commands/doctor";

// The frozen agent contract: SETUP.md and the configure-blackbox skill key
// off these fields. Extending is fine; renaming/removing is a breaking change.
const probeSchema = z.object({
  enabled: z.boolean(),
  path: z.string(),
  exists: z.boolean(),
  files: z.number(),
  newest: z.string().nullable(),
  events_in_store: z.number(),
});

const reportSchema = z.object({
  ok: z.boolean(),
  problems: z.array(z.string()),
  config: z.object({
    path: z.string(),
    exists: z.boolean(),
    valid: z.boolean(),
    legacy_files: z.record(z.string(), z.boolean()),
    shadowed: z.array(z.string()),
  }),
  store: z.object({
    path: z.string(),
    exists: z.boolean(),
    usage_events: z.number(),
    work_units: z.number(),
    last_scan_at: z.string().nullable(),
  }),
  sources: z.object({
    claude: probeSchema,
    codex: probeSchema,
    antigravity: probeSchema,
    litellm: probeSchema,
    lmstudio: probeSchema,
  }),
  read_errors: z.array(
    z.object({
      source: z.string(),
      pass: z.enum(["usage", "behavior"]),
      file: z.string(),
      error: z.string(),
      at: z.string(),
    }),
  ),
  git: z.object({
    discovered_repos: z.array(z.string()),
    include: z.array(z.string()),
    exclude: z.array(z.string()),
  }),
  skeleton_crew: z.object({
    desktop_root: z.string(),
    events_db: z.string(),
    events_db_exists: z.boolean(),
    root: z.string(),
    legacy_events_db: z.string().nullable(),
    legacy_events_db_exists: z.boolean(),
    note: z.string(),
  }),
  pricing: z.object({
    path: z.string(),
    last_verified: z.string().nullable(),
    stale: z.boolean(),
  }),
});

let tmp: { dir: string; cleanup: () => void };
const ENV = [
  "BLACKBOX_CONFIG",
  "BLACKBOX_CLAUDE_ROOT",
  "BLACKBOX_CODEX_ROOT",
  "BLACKBOX_ANTIGRAVITY_ROOT",
  "BLACKBOX_LITELLM_LOG",
  "BLACKBOX_LMSTUDIO_LOGS",
  "BLACKBOX_STORE_DB",
  "BLACKBOX_PRICING",
];
let saved: Record<string, string | undefined>;
let logs: string[];

beforeEach(() => {
  tmp = tmpDir("cli-doctor");
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  logs = [];
  vi.spyOn(console, "log").mockImplementation((...a) => {
    logs.push(a.join(" "));
  });

  process.env.BLACKBOX_CONFIG = path.join(tmp.dir, "config.yaml");
  process.env.BLACKBOX_CLAUDE_ROOT = path.join(tmp.dir, "nope-claude");
  process.env.BLACKBOX_CODEX_ROOT = path.join(tmp.dir, "nope-codex");
  process.env.BLACKBOX_ANTIGRAVITY_ROOT = path.join(tmp.dir, "nope-antigravity");
  process.env.BLACKBOX_LITELLM_LOG = path.join(tmp.dir, "nope.jsonl");
  process.env.BLACKBOX_LMSTUDIO_LOGS = path.join(tmp.dir, "nope-lmstudio");
  process.env.BLACKBOX_STORE_DB = path.join(tmp.dir, "store.db");
  const pricing = path.join(tmp.dir, "pricing.yaml");
  fs.writeFileSync(
    pricing,
    `last_verified: "${new Date().toISOString().slice(0, 10)}"\nmodels:\n  gpt-5:\n    input_per_m: 1\n    output_per_m: 2\n`,
  );
  process.env.BLACKBOX_PRICING = pricing;
  clearConfigCache();
  clearPricingCache();
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  tmp.cleanup();
  clearConfigCache();
  clearPricingCache();
  vi.restoreAllMocks();
});

describe("blackbox doctor", () => {
  it("report matches the frozen schema; missing enabled sources are problems", () => {
    const report = buildReport();
    expect(() => reportSchema.parse(report)).not.toThrow();
    // Everything missing → not ok, one problem per enabled source + store.
    expect(report.ok).toBe(false);
    expect(report.problems.some((p) => p.includes("'claude'"))).toBe(true);
    expect(report.problems.some((p) => p.includes("store"))).toBe(true);
  });

  it("--json emits parseable JSON and exit 1 while problems exist", async () => {
    expect(await doctor(["--json"])).toBe(1);
    const parsed = reportSchema.parse(JSON.parse(logs.join("\n")));
    expect(parsed.ok).toBe(false);
  });

  it("disabled sources are not problems; healthy env exits 0", async () => {
    fs.writeFileSync(
      path.join(tmp.dir, "config.yaml"),
      "sources:\n  claude: {enabled: false}\n  codex: {enabled: false}\n  antigravity: {enabled: false}\n  litellm: {enabled: false}\n  lmstudio: {enabled: false}\n",
    );
    clearConfigCache();
    // Store exists (empty is fine — no source files on disk to contradict it).
    const { withStore } = await import("@/lib/store");
    withStore(() => undefined, path.join(tmp.dir, "store.db"));

    expect(await doctor(["--json"])).toBe(0);
    const parsed = reportSchema.parse(JSON.parse(logs.join("\n")));
    expect(parsed.ok).toBe(true);
    expect(parsed.sources.claude.enabled).toBe(false);
  });

  it("counts Antigravity conversation stores and the events scanned from them", async () => {
    const root = path.join(tmp.dir, "agy");
    fs.mkdirSync(path.join(root, "conversations"), { recursive: true });
    fs.writeFileSync(path.join(root, "conversations", "dbd7cffe-dc6c-45da-9818-38c89c97a989.db"), "");
    fs.writeFileSync(path.join(root, "conversations", "dbd7cffe-dc6c-45da-9818-38c89c97a989.db-wal"), "");
    fs.writeFileSync(path.join(root, "conversation_summaries.db"), "");
    process.env.BLACKBOX_ANTIGRAVITY_ROOT = root;
    const report = buildReport();
    expect(report.sources.antigravity).toMatchObject({ enabled: true, exists: true, files: 1, path: root });
    expect(report.problems.some((p) => p.includes("'antigravity' is enabled but its path is missing"))).toBe(false);
    expect(report.problems.some((p) => p.includes("'antigravity' has 1 file(s) on disk but 0 events"))).toBe(true);
  });
});
