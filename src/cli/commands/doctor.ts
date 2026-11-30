import fs from "node:fs";
import {
  configPath,
  crew,
  paths,
  reposSection,
  shadowedLegacyFiles,
  SOURCE_NAMES,
  validateConfigFile,
} from "../../lib/config";
import { loadPricing } from "../../lib/rates";
import { getOffset, withStore } from "../../lib/store";
import { discoverRepos } from "../../lib/ingest/git";
import { listReadErrors, type ReadError } from "../../lib/ingest/util";
import { probeSources } from "../detect";
import { hasFlag, printJson } from "../args";

/**
 * Health report: config validity, store contents, per-source detection, git
 * discovery, integrations, pricing staleness. `--json` emits the machine
 * shape agents consume (see zod schema in test/lib/cli/doctor.test.ts).
 * Exit 0 = healthy, 1 = problems found.
 */

const SOURCES = SOURCE_NAMES;

export interface DoctorReport {
  ok: boolean;
  problems: string[];
  config: {
    path: string;
    exists: boolean;
    valid: boolean;
    legacy_files: Record<string, boolean>;
    shadowed: string[];
  };
  store: {
    path: string;
    exists: boolean;
    usage_events: number;
    work_units: number;
    last_scan_at: string | null;
  };
  sources: Record<
    string,
    {
      enabled: boolean;
      path: string;
      exists: boolean;
      files: number;
      newest: string | null;
      events_in_store: number;
    }
  >;
  /** Files the last scan could not read — their usage is missing from the store. */
  read_errors: ReadError[];
  git: { discovered_repos: string[]; include: string[]; exclude: string[] };
  skeleton_crew: {
    desktop_root: string;
    events_db: string;
    events_db_exists: boolean;
    root: string;
    legacy_events_db: string | null;
    legacy_events_db_exists: boolean;
    note: string;
  };
  pricing: { path: string; last_verified: string | null; stale: boolean };
}

export function buildReport(): DoctorReport {
  const problems: string[] = [];

  // config
  const cfgPath = configPath();
  const validation = validateConfigFile();
  const cfgExists = validation.exists;
  const cfgValid = validation.valid;
  if (!cfgValid) {
    problems.push(
      `config file ${cfgPath} is invalid — being ignored (${validation.errors[0] ?? "parse error"})`,
    );
  }
  const legacyFiles: Record<string, boolean> = {
    "repos.yaml": fs.existsSync(paths.reposFile()),
    "rules.yaml": fs.existsSync(paths.rulesFile()),
    "points.yaml": fs.existsSync(paths.pointsFile()),
  };

  // store + per-source event counts + git discovery
  const storePath = paths.storeDb();
  const storeExists = fs.existsSync(storePath);
  let usageEvents = 0;
  let workUnits = 0;
  let lastScan: string | null = null;
  const eventsBySource: Record<string, number> = {};
  let discovered: string[] = [];
  let readErrors: ReadError[] = [];
  const repos = reposSection();
  if (storeExists) {
    withStore((db) => {
      usageEvents = (db.prepare("SELECT COUNT(*) c FROM usage_events").get() as { c: number }).c;
      workUnits = (db.prepare("SELECT COUNT(*) c FROM work_units").get() as { c: number }).c;
      for (const row of db
        .prepare("SELECT source, COUNT(*) c FROM usage_events GROUP BY source")
        .all() as { source: string; c: number }[]) {
        eventsBySource[row.source] = row.c;
      }
      const stamps = [...SOURCES, "git", "session-tags", "agent-events"]
        .map((s) => getOffset(db, s, "last_scan_at"))
        .filter((v): v is string => typeof v === "string")
        .sort();
      lastScan = stamps[stamps.length - 1] ?? null;
      discovered = discoverRepos(db, repos);
      readErrors = listReadErrors(db);
    });
  }

  // sources
  const probes = probeSources();
  const sources: DoctorReport["sources"] = {};
  for (const name of SOURCES) {
    const p = probes[name];
    sources[name] = { ...p, events_in_store: eventsBySource[name] ?? 0 };
    if (p.enabled && !p.exists) {
      problems.push(
        `source '${name}' is enabled but its path is missing: ${p.path} (disable it in config.yaml sources.${name}.enabled or fix the path)`,
      );
    }
    if (p.enabled && p.exists && p.files > 0 && (eventsBySource[name] ?? 0) === 0) {
      problems.push(
        `source '${name}' has ${p.files} file(s) on disk but 0 events in the store — run: blackbox scan --full`,
      );
    }
  }

  for (const e of readErrors) {
    problems.push(
      `source '${e.source}' could not read ${e.file} (${e.pass} pass, ${e.at}): ${e.error} — its ${e.pass === "usage" ? "usage" : "session behavior"} is missing from the store`,
    );
  }

  if (!storeExists) {
    problems.push(`store ${storePath} does not exist yet — run: blackbox scan --full --fetch`);
  }

  // integrations + pricing
  const crewInfo = crew();
  const eventsDbExists = fs.existsSync(paths.eventsDb());
  const legacyEventsDb = paths.legacyEventsDb();
  const pricing = loadPricing();
  const verified = pricing.last_verified ?? null;
  const stale =
    verified === null || Date.now() - Date.parse(verified) > 90 * 86_400_000;
  if (stale) problems.push("pricing.yaml last_verified is stale (>90d) — run: blackbox rates");

  return {
    ok: problems.length === 0,
    problems,
    config: {
      path: cfgPath,
      exists: cfgExists,
      valid: cfgValid,
      legacy_files: legacyFiles,
      shadowed: shadowedLegacyFiles(),
    },
    store: {
      path: storePath,
      exists: storeExists,
      usage_events: usageEvents,
      work_units: workUnits,
      last_scan_at: lastScan,
    },
    sources,
    read_errors: readErrors,
    git: { discovered_repos: discovered, include: repos.include, exclude: repos.exclude },
    skeleton_crew: {
      /** Desktop server profile — the default source of workflow data. */
      desktop_root: crewInfo.desktopRoot,
      events_db: paths.eventsDb(),
      events_db_exists: eventsDbExists,
      /** Retired legacy pipeline: root classifies historical cwds only. */
      root: crewInfo.root,
      legacy_events_db: legacyEventsDb,
      legacy_events_db_exists: legacyEventsDb !== null && fs.existsSync(legacyEventsDb),
      note: "optional integration — absent is fine unless you run Skeleton Crew",
    },
    pricing: { path: paths.pricingFile(), last_verified: verified, stale },
  };
}

export async function run(argv: string[]): Promise<number> {
  const report = buildReport();
  if (hasFlag(argv, "--json")) {
    printJson(report);
    return report.ok ? 0 : 1;
  }

  console.log(`blackbox doctor — ${report.ok ? "healthy" : `${report.problems.length} problem(s)`}\n`);
  console.log(`config:  ${report.config.path} ${report.config.exists ? (report.config.valid ? "(valid)" : "(INVALID)") : "(absent — run: blackbox init)"}`);
  for (const s of report.config.shadowed) console.log(`  ⚠ shadowed by config.yaml: ${s}`);
  console.log(
    `store:   ${report.store.path} — ${report.store.usage_events} usage events, ${report.store.work_units} work units, last scan ${report.store.last_scan_at ?? "never"}`,
  );
  console.log("sources:");
  for (const [name, s] of Object.entries(report.sources)) {
    const state = !s.enabled
      ? "disabled"
      : s.exists
        ? `${s.files} file(s), newest ${s.newest ?? "?"}, ${s.events_in_store} events in store`
        : "PATH MISSING";
    console.log(`  ${name.padEnd(9)} ${state}  (${s.path})`);
  }
  if (report.read_errors.length > 0) {
    console.log(`unread:  ${report.read_errors.length} file(s) could not be read — see problems`);
  }
  console.log(
    `git:     ${report.git.discovered_repos.length} repo(s) discovered, ${report.git.include.length} pinned via include`,
  );
  const sc = report.skeleton_crew;
  const legacy =
    sc.legacy_events_db === null
      ? "not configured"
      : `${sc.legacy_events_db} ${sc.legacy_events_db_exists ? "present" : "ABSENT"}`;
  console.log(
    `crew:    ${sc.events_db} ${sc.events_db_exists ? "present" : "absent (optional)"}; legacy ${legacy}`,
  );
  console.log(
    `pricing: ${report.pricing.path} — verified ${report.pricing.last_verified ?? "never"}${report.pricing.stale ? " (STALE)" : ""}`,
  );
  if (report.problems.length > 0) {
    console.log("\nproblems:");
    for (const p of report.problems) console.log(`  ✗ ${p}`);
  }
  return report.ok ? 0 : 1;
}
