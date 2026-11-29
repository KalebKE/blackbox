import fs from "node:fs";
import path from "node:path";
import * as yaml from "../../lib/yaml";
import {
  configPath,
  crew,
  paths,
  resolvedConfig,
  type ConfigTagRule,
} from "../../lib/config";
import { renderConfigYaml } from "../render-config";
import { hasFlag, printJson } from "../args";

/**
 * `blackbox config`          — effective settings with per-key provenance
 * `blackbox config --json`
 * `blackbox config migrate`  — consolidate legacy split files (repos.yaml,
 *                              rules.yaml) into ~/.blackbox/config.yaml.
 *                              points.yaml stays (tune --write owns it).
 *   [--dry-run]                print the result instead of writing
 *   [--force]                  overwrite an existing config.yaml
 */

// Aliases that used to ship in code (removed for generic installs). Seeded on
// migration ONLY when a crew events.db is present — i.e. machines that were
// relying on them.
const EX_SHIPPED_TAG_ALIASES: Record<string, string> = {
  billfold: "billfold-backend",
  obd2: "obd2-android",
};

function loadYamlMap(p: string): Record<string, unknown> | null {
  try {
    const doc = yaml.load(fs.readFileSync(p, "utf8"));
    return typeof doc === "object" && doc !== null && !Array.isArray(doc)
      ? (doc as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function strMap(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) out[k] = String(v);
  }
  return out;
}

function strList(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.map(String) : [];
}

function migrate(argv: string[]): number {
  const target = configPath();
  const dryRun = hasFlag(argv, "--dry-run");
  const force = hasFlag(argv, "--force");
  if (fs.existsSync(target) && !dryRun && !force) {
    console.error(`${target} already exists — re-run with --force to overwrite (or --dry-run)`);
    return 1;
  }

  const legacyRepos = loadYamlMap(paths.reposFile());
  let legacyRules: ConfigTagRule[] = [];
  try {
    const doc = yaml.load(fs.readFileSync(paths.rulesFile(), "utf8"));
    if (Array.isArray(doc)) {
      legacyRules = doc
        .filter(
          (e): e is { match: Record<string, unknown>; tags: unknown[] } =>
            typeof e === "object" && e !== null && "match" in e && "tags" in e,
        )
        .map((e) => ({ match: strMap(e.match), tags: e.tags.map(String) }));
    }
  } catch {
    // no rules.yaml
  }

  const crewPresent = fs.existsSync(paths.eventsDb());
  const tagAliases = {
    ...(crewPresent ? EX_SHIPPED_TAG_ALIASES : {}),
    ...strMap(legacyRepos?.tag_aliases),
  };

  const content = renderConfigYaml({
    repos: {
      include: strList(legacyRepos?.include),
      exclude: strList(legacyRepos?.exclude),
      since: typeof legacyRepos?.since === "string" ? legacyRepos.since : null,
      authors: strList(legacyRepos?.authors),
      names: strMap(legacyRepos?.names),
      tag_aliases: tagAliases,
    },
    modelAliases: strMap(legacyRepos?.model_aliases),
    tagRules: legacyRules,
    // `root` is the LEGACY pipeline root (cwd fragments for its history);
    // the desktop store's directory must never be written there.
    crewRoot: fs.existsSync(path.join(crew().root, "events.db")) ? crew().root : null,
  });

  if (dryRun) {
    console.log(content);
    console.log(`# dry run — would write ${target}`);
    return 0;
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  console.log(`wrote ${target}`);
  console.log(
    "legacy files were NOT modified — they are now shadowed by config.yaml\n(doctor reports this); delete them once you're happy with the migration.",
  );
  if (crewPresent && Object.keys(EX_SHIPPED_TAG_ALIASES).length > 0) {
    console.log(
      "seeded previously-shipped crew tag aliases (billfold, obd2) — remove them\nfrom repos.tag_aliases if they don't apply to this machine.",
    );
  }
  return 0;
}

export async function run(argv: string[]): Promise<number> {
  if (argv[0] === "migrate") return migrate(argv.slice(1));

  const rows = resolvedConfig();
  if (hasFlag(argv, "--json")) {
    printJson({ config_path: configPath(), settings: rows });
    return 0;
  }
  console.log(`config file: ${configPath()} ${fs.existsSync(configPath()) ? "" : "(absent)"}\n`);
  const w = Math.max(...rows.map((r) => r.key.length));
  for (const r of rows) {
    console.log(`  ${r.key.padEnd(w)}  [${r.source.padEnd(7)}]  ${r.value}`);
  }
  return 0;
}
