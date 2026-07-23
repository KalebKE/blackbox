import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import yaml from "js-yaml";

/**
 * Local-model name canonicalization. Local serving stacks multiply one model
 * into many "names" — LM Studio instance suffixes (`model:2`) and operator
 * deployment aliases (`9b-1`, `9b-test` → qwen/qwen3.5-9b). One model, one
 * row: `:N` suffixes strip generically; aliases resolve via
 * `model_aliases:` in `~/.blackbox/repos.yaml` (key matches exactly or as a
 * `key-` prefix), shipped default `9b → qwen/qwen3.5-9b`.
 */

const SHIPPED: Record<string, string> = {
  "9b": "qwen/qwen3.5-9b",
};

let cache: Record<string, string> | null = null;

/** Tests only. */
export function clearModelAliasCache(): void {
  cache = null;
}

function aliases(): Record<string, string> {
  if (cache) return cache;
  const out = { ...SHIPPED };
  const p = process.env.BLACKBOX_REPOS ?? path.join(os.homedir(), ".blackbox", "repos.yaml");
  try {
    const doc = yaml.load(fs.readFileSync(p, "utf8")) as Record<string, unknown> | null;
    if (doc && typeof doc.model_aliases === "object" && doc.model_aliases !== null) {
      for (const [k, v] of Object.entries(doc.model_aliases as Record<string, unknown>)) {
        out[k] = String(v);
      }
    }
  } catch {
    // no config — shipped defaults
  }
  cache = out;
  return out;
}

export function normalizeModel(model: string): string {
  // LM Studio multi-instance suffix: "model:2" → "model".
  const base = model.replace(/:\d+$/, "");
  const map = aliases();
  if (map[base]) return map[base];
  for (const [key, canonical] of Object.entries(map)) {
    if (base.startsWith(key + "-")) return canonical;
  }
  return base;
}
