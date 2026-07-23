import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { configPath, paths } from "../../lib/config";
import { probeSources, type SourceProbe } from "../detect";
import { renderConfigYaml } from "../render-config";
import { argValue, hasFlag, printJson } from "../args";

/**
 * First-run setup: probe every telemetry source, write a commented
 * ~/.blackbox/config.yaml reflecting what this machine actually has, and
 * print the next steps. Detection is read-only; the only write is the config
 * file (refused without --force when one exists).
 *
 *   blackbox init [--force] [--authors a@x,b@y] [--json]
 */

function gitEmail(): string | null {
  try {
    const out = execFileSync("git", ["config", "--global", "user.email"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out === "" ? null : out;
  } catch {
    return null;
  }
}

function crewRootIfPresent(): string | null {
  const root = path.join(os.homedir(), ".skeleton-crew");
  return fs.existsSync(path.join(root, "events.db")) ? root : null;
}

export async function run(argv: string[]): Promise<number> {
  const target = configPath();
  const json = hasFlag(argv, "--json");
  const force = hasFlag(argv, "--force");
  const authors = (argValue(argv, "--authors") ?? "")
    .split(",")
    .map((a) => a.trim())
    .filter((a) => a !== "");
  const pointsModeArg = argValue(argv, "--points-mode") ?? "estimate";
  if (!["estimate", "constant", "strict"].includes(pointsModeArg)) {
    const msg = `--points-mode must be estimate|constant|strict (got ${JSON.stringify(pointsModeArg)})`;
    if (json) printJson({ ok: false, error: msg });
    else console.error(msg);
    return 1;
  }
  const pointsMode = pointsModeArg as "estimate" | "constant" | "strict";

  if (fs.existsSync(target) && !force) {
    const msg = `${target} already exists — re-run with --force to overwrite`;
    if (json) printJson({ ok: false, error: msg, config_path: target });
    else console.error(msg);
    return 1;
  }

  const probes = probeSources();
  const crewRoot = crewRootIfPresent();
  const email = gitEmail();

  const content = renderConfigYaml({
    sources: Object.fromEntries(
      (Object.entries(probes) as [string, SourceProbe][]).map(([name, p]) => [
        name,
        { path: p.path, enabled: p.exists },
      ]),
    ),
    repos: { authors },
    crewRoot,
    suggestedAuthor: email,
    pointsMode,
  });

  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);

  const report = {
    ok: true,
    config_path: target,
    sources: probes,
    skeleton_crew: { detected: crewRoot !== null, root: crewRoot },
    suggested_author: email,
    authors_active: authors,
    points_mode: pointsMode,
    store: paths.storeDb(),
    next_steps: [
      "blackbox scan --full --fetch   # backfill everything (git-fetches each repo)",
      "blackbox doctor                # verify every source landed events",
      "npm run dev                    # dashboard on http://localhost:4002",
    ],
  };

  if (json) {
    printJson(report);
    return 0;
  }

  console.log(`wrote ${target}\n\ndetected sources:`);
  for (const [name, p] of Object.entries(probes)) {
    console.log(
      `  ${name.padEnd(9)} ${p.exists ? `${p.files} file(s), newest ${p.newest ?? "?"}` : "not found (enabled: false)"}  (${p.path})`,
    );
  }
  console.log(
    `  crew      ${crewRoot !== null ? `events.db at ${crewRoot}` : "not detected (optional pipeline integration)"}`,
  );
  if (email !== null && authors.length === 0) {
    console.log(
      `\nnote: commit-author filter left OFF (counting all authors). To count only\nyour commits: blackbox init --force --authors ${email}`,
    );
  }
  console.log(
    `\npointing policy: ${pointsMode}` +
      (pointsMode === "estimate"
        ? " (diff-size heuristic; --points-mode constant|strict for other policies)"
        : ""),
  );
  console.log(`\nnext steps:`);
  for (const step of report.next_steps) console.log(`  ${step}`);
  return 0;
}
