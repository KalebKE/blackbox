import fs from "node:fs";
import path from "node:path";
import { paths, sourceEnabled, type SourceName } from "../lib/config";

/**
 * Source detection shared by `blackbox init` and `blackbox doctor`: probe
 * each telemetry source's resolved location (env > config > default) and
 * report what a scan would find. Read-only and cheap — file counts walk at
 * most two directory levels.
 */

export interface SourceProbe {
  enabled: boolean;
  path: string;
  exists: boolean;
  files: number;
  newest: string | null; // ISO mtime of the newest matching file
}

function newestIso(times: number[]): string | null {
  return times.length > 0 ? new Date(Math.max(...times)).toISOString() : null;
}

/** Count files matching `match` up to `depth` directory levels below root. */
function walkCount(root: string, match: (name: string) => boolean, depth: number): {
  files: number;
  newest: string | null;
} {
  let files = 0;
  const times: number[] = [];
  const visit = (dir: string, level: number): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (level < depth) visit(p, level + 1);
      } else if (match(e.name)) {
        files += 1;
        try {
          times.push(fs.statSync(p).mtimeMs);
        } catch {
          // raced away
        }
      }
    }
  };
  visit(root, 0);
  return { files, newest: newestIso(times) };
}

function probeDir(name: SourceName, root: string, match: (n: string) => boolean, depth: number): SourceProbe {
  const exists = fs.existsSync(root);
  const counts = exists ? walkCount(root, match, depth) : { files: 0, newest: null };
  return { enabled: sourceEnabled(name), path: root, exists, ...counts };
}

function probeFile(name: SourceName, file: string): SourceProbe {
  let exists = false;
  let newest: string | null = null;
  try {
    const st = fs.statSync(file);
    exists = st.isFile();
    newest = new Date(st.mtimeMs).toISOString();
  } catch {
    // absent
  }
  return { enabled: sourceEnabled(name), path: file, exists, files: exists ? 1 : 0, newest };
}

/** agy keeps one SQLite file per conversation under `<root>/conversations/`. */
function probeAntigravity(root: string): SourceProbe {
  const exists = fs.existsSync(root);
  const counts = exists
    ? walkCount(path.join(root, "conversations"), (n) => n.endsWith(".db"), 0)
    : { files: 0, newest: null };
  return { enabled: sourceEnabled("antigravity"), path: root, exists, ...counts };
}

export function probeSources(): Record<SourceName, SourceProbe> {
  return {
    claude: probeDir("claude", paths.claudeRoot(), (n) => n.endsWith(".jsonl"), 3),
    codex: probeDir("codex", paths.codexRoot(), (n) => n.startsWith("rollout-") && n.endsWith(".jsonl"), 4),
    antigravity: probeAntigravity(paths.antigravityRoot()),
    litellm: probeFile("litellm", paths.litellmLog()),
    lmstudio: probeDir("lmstudio", paths.lmstudioLogs(), (n) => n.endsWith(".log"), 2),
  };
}
