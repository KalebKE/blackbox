import { modelAliases } from "./config";

/**
 * Local-model name canonicalization. Local serving stacks multiply one model
 * into many "names" — LM Studio instance suffixes (`model:2`) and operator
 * deployment aliases (`9b-1`, `9b-test` → qwen/qwen3.5-9b). One model, one
 * row: `:N` suffixes strip generically; aliases resolve via config.yaml
 * `models.aliases:` (legacy repos.yaml `model_aliases:`), where a key matches
 * exactly or as a `key-` prefix. No shipped aliases — deployment naming is
 * machine-specific; `blackbox init`/`config migrate` seed them.
 */

let cache: Record<string, string> | null = null;

/** Tests only. */
export function clearModelAliasCache(): void {
  cache = null;
}

function aliases(): Record<string, string> {
  if (cache) return cache;
  cache = modelAliases();
  return cache;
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
