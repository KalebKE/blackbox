import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as yaml from "./yaml";
import { pointsMode, pointsSection, type PointsMode } from "./config";

/**
 * Deterministic, layered story-point resolver.
 *
 * MIRRORED CONTRACT — the default ladder here is duplicated in skeleton-crew
 * (apps/crew_core/lib/crew/corpus.ex: @files_buckets, @lines_buckets,
 * @max_bucket) so both systems agree on what a realized point is. There is no
 * compile-time link between them: changing a bucket edge here without changing
 * it there silently makes the two calibration surfaces incomparable. The same
 * applies to the rework rule (ingest/git.ts stampRework ↔ Crew.Corpus.Rework).
 *
 * What a point IS: diff SIZE, not difficulty and not output. A large
 * mechanical rename and a subtle concurrency fix of equal length score the
 * same. Dashboard efficiency in deliveries/efficiency.ts uses assessed
 * complexity and expert effort for merged or verified-clean PRs.
 *
 * Three layers, highest precedence first; returns `{points, method}` or null:
 *
 *  1. explicit  — markdown markers `**N SP**` / `**Points:** N` in a body
 *  2. label     — effort labels (low/xs→1 … xhigh/xl→8)
 *  3. fallback  — governed by `points.mode` (config.yaml):
 *       estimate (default) — diff-size buckets over {files_changed,
 *                 insertions+deletions}; point value is the MAX of the two
 *                 dimensions' buckets (growing a diff never lowers the
 *                 estimate — monotonic)
 *       constant — every delivery with a non-empty diff = 1 point
 *                 (tokens/SP degenerates to tokens-per-delivery)
 *       strict   — 0 points, method "none" (delivery tracked, contributes
 *                 nothing to /SP math)
 *
 * Label map and diff buckets are CONFIGURABLE via `~/.blackbox/points.yaml`
 * (env `BLACKBOX_POINTS`), typically written by `npm run points:tune`.
 * Resolution stays deterministic: nothing changes unless the operator changed
 * the config. Invalid or non-monotonic configs are rejected (warn once,
 * built-in defaults apply) so the monotonicity property survives any config.
 *
 * Pure resolution core; config loading is the only I/O.
 */

export type PointsMethod = "explicit" | "label" | "estimated" | "constant" | "none";

export interface DiffStats {
  files_changed?: number;
  insertions?: number;
  deletions?: number;
}

export interface PointsInput {
  body?: string | null;
  label?: string | null;
  diff?: DiffStats | null;
}

export type PointsResult = { points: number; method: PointsMethod } | null;

/** [max inclusive threshold, points] — first matching threshold wins. */
export type Bucket = [number, number];

export interface PointsConfig {
  effort_labels: Record<string, number>;
  files_buckets: Bucket[];
  lines_buckets: Bucket[];
  max_bucket: number;
}

export const DEFAULT_POINTS_CONFIG: PointsConfig = {
  effort_labels: {
    low: 1,
    xs: 1,
    small: 2,
    s: 2,
    medium: 3,
    m: 3,
    high: 5,
    l: 5,
    xhigh: 8,
    xl: 8,
  },
  files_buckets: [
    [2, 1],
    [5, 2],
    [10, 3],
    [20, 5],
  ],
  lines_buckets: [
    [50, 1],
    [200, 2],
    [600, 3],
    [2000, 5],
  ],
  max_bucket: 8,
};

// -------------------------------------------------------------------
// Config loading (mtime-cached, validated)
// -------------------------------------------------------------------

let configCache: { path: string; mtimeMs: number; config: PointsConfig } | null = null;
let warned = false;

export function pointsConfigPath(): string {
  return process.env.BLACKBOX_POINTS ?? path.join(os.homedir(), ".blackbox", "points.yaml");
}

/** Tests only: drop the parsed-config cache. */
export function clearPointsCache(): void {
  configCache = null;
  warned = false;
}

const LADDER_KEYS = ["effort_labels", "files_buckets", "lines_buckets", "max_bucket"];

/** Whether an inline `points:` section carries ladder config (vs only `mode`). */
export function hasLadderKeys(section: Record<string, unknown> | null): boolean {
  return section !== null && LADDER_KEYS.some((k) => section[k] !== undefined);
}

/**
 * Active LADDER config. Precedence: BLACKBOX_POINTS file > config.yaml
 * `points:` section (only when it has ladder keys — a `mode:`-only section
 * is policy, not tuning) > legacy points.yaml > shipped defaults. Note
 * `tune --write` emits points.yaml — inline ladder keys shadow it.
 */
export function pointsConfig(): PointsConfig {
  const p = pointsConfigPath();
  const envSet = process.env.BLACKBOX_POINTS !== undefined;
  if (!envSet) {
    const inline = pointsSection();
    if (hasLadderKeys(inline)) {
      const ladder = { ...inline };
      delete ladder.mode;
      const cfg = normalizeConfig(ladder);
      if (cfg !== null) return cfg;
      warnOnce("config.yaml points: section is invalid or non-monotonic — using defaults");
      return DEFAULT_POINTS_CONFIG;
    }
  }
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(p).mtimeMs;
  } catch {
    return DEFAULT_POINTS_CONFIG; // no custom config — the normal state
  }

  if (configCache && configCache.path === p && configCache.mtimeMs === mtimeMs) {
    return configCache.config;
  }

  const config = parseConfig(p);
  configCache = { path: p, mtimeMs, config };
  return config;
}

function parseConfig(p: string): PointsConfig {
  try {
    const doc = yaml.load(fs.readFileSync(p, "utf8"));
    const cfg = normalizeConfig(doc);
    if (cfg === null) {
      warnOnce(`points config ${p} is invalid or non-monotonic — using defaults`);
      return DEFAULT_POINTS_CONFIG;
    }
    return cfg;
  } catch (e) {
    warnOnce(`failed to parse points config ${p}: ${e}`);
    return DEFAULT_POINTS_CONFIG;
  }
}

function normalizeConfig(doc: unknown): PointsConfig | null {
  if (typeof doc !== "object" || doc === null) return null;
  const d = doc as Record<string, unknown>;

  const labels = normalizeLabels(d.effort_labels) ?? DEFAULT_POINTS_CONFIG.effort_labels;
  const files = normalizeBuckets(d.files_buckets) ?? DEFAULT_POINTS_CONFIG.files_buckets;
  const lines = normalizeBuckets(d.lines_buckets) ?? DEFAULT_POINTS_CONFIG.lines_buckets;
  const maxBucket =
    typeof d.max_bucket === "number" && d.max_bucket > 0
      ? d.max_bucket
      : DEFAULT_POINTS_CONFIG.max_bucket;

  // Explicitly-provided-but-broken sections invalidate the whole config —
  // a silently half-applied tuning would be worse than none.
  if (
    (d.effort_labels !== undefined && normalizeLabels(d.effort_labels) === null) ||
    (d.files_buckets !== undefined && normalizeBuckets(d.files_buckets) === null) ||
    (d.lines_buckets !== undefined && normalizeBuckets(d.lines_buckets) === null)
  ) {
    return null;
  }

  // The escape hatch bucket must not undercut the last threshold's points.
  const lastPoints = Math.max(
    files[files.length - 1]?.[1] ?? 0,
    lines[lines.length - 1]?.[1] ?? 0,
  );
  if (maxBucket < lastPoints) return null;

  return { effort_labels: labels, files_buckets: files, lines_buckets: lines, max_bucket: maxBucket };
}

function normalizeLabels(raw: unknown): Record<string, number> | null {
  if (raw === undefined) return null;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v !== "number" || v <= 0) return null;
    out[k.toLowerCase()] = v;
  }
  return Object.keys(out).length > 0 ? out : null;
}

// Valid buckets: thresholds strictly ascending, points non-decreasing.
function normalizeBuckets(raw: unknown): Bucket[] | null {
  if (raw === undefined) return null;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out: Bucket[] = [];
  for (const entry of raw) {
    if (!Array.isArray(entry) || entry.length !== 2) return null;
    const [max, pts] = entry;
    if (typeof max !== "number" || typeof pts !== "number" || pts <= 0) return null;
    out.push([max, pts]);
  }
  for (let i = 1; i < out.length; i++) {
    if (out[i][0] <= out[i - 1][0]) return null; // thresholds must ascend
    if (out[i][1] < out[i - 1][1]) return null; // points must not decrease
  }
  return out;
}

function warnOnce(msg: string): void {
  if (!warned) {
    warned = true;
    console.warn(`Blackbox points: ${msg}`);
  }
}

// -------------------------------------------------------------------
// Resolution
// -------------------------------------------------------------------

/**
 * Full resolution for push producers: explicit marker → label → the
 * mode-dependent fallback layer. Explicit and label ALWAYS win — the mode
 * only decides what happens when the producer said nothing.
 */
export function resolve(input: PointsInput, config?: PointsConfig, mode?: PointsMode): PointsResult {
  return (
    explicit(input.body) ?? label(input.label, config) ?? fallbackLayer(input.diff, config, mode)
  );
}

/**
 * Policy-aware resolution for git deliveries (no label channel): explicit
 * marker in the commit message → mode fallback. An empty diff is never a
 * delivery in any mode.
 */
export function resolveDelivery(
  message: string | null | undefined,
  diff: DiffStats | null | undefined,
  mode?: PointsMode,
): PointsResult {
  return explicit(message) ?? fallbackLayer(diff, undefined, mode);
}

function fallbackLayer(
  diff: DiffStats | null | undefined,
  config?: PointsConfig,
  mode?: PointsMode,
): PointsResult {
  const m = mode ?? pointsMode();
  if (m === "estimate") return estimated(diff, config);
  if (!diffPresent(diff)) return null; // no deliverable diff → overhead, every mode
  return m === "constant" ? { points: 1, method: "constant" } : { points: 0, method: "none" };
}

function diffPresent(diff: DiffStats | null | undefined): boolean {
  if (!diff || typeof diff !== "object") return false;
  return nn(diff.files_changed) > 0 || nn(diff.insertions) + nn(diff.deletions) > 0;
}

export function explicit(body: string | null | undefined): PointsResult {
  if (typeof body !== "string") return null;
  const sp = body.match(/\*\*(\d+(?:\.\d+)?)\s*SP\*\*/i);
  if (sp) return { points: parseFloat(sp[1]), method: "explicit" };
  const pts = body.match(/\*\*Points:\*\*\s*(\d+(?:\.\d+)?)/i);
  if (pts) return { points: parseFloat(pts[1]), method: "explicit" };
  return null;
}

export function label(effort: string | null | undefined, config?: PointsConfig): PointsResult {
  if (typeof effort !== "string") return null;
  const cfg = config ?? pointsConfig();
  const pts = cfg.effort_labels[effort.toLowerCase()];
  return pts === undefined ? null : { points: pts, method: "label" };
}

export function estimated(diff: DiffStats | null | undefined, config?: PointsConfig): PointsResult {
  if (!diff || typeof diff !== "object") return null;
  const cfg = config ?? pointsConfig();
  const files = nn(diff.files_changed);
  const lines = nn(diff.insertions) + nn(diff.deletions);
  if (files <= 0 && lines <= 0) return null; // no deliverable diff → overhead
  return {
    points: Math.max(
      bucket(files, cfg.files_buckets, cfg.max_bucket),
      bucket(lines, cfg.lines_buckets, cfg.max_bucket),
    ),
    method: "estimated",
  };
}

function bucket(value: number, thresholds: Bucket[], maxBucket: number): number {
  for (const [max, pts] of thresholds) if (value <= max) return pts;
  return maxBucket;
}

function nn(n: number | undefined): number {
  return typeof n === "number" && n > 0 ? Math.trunc(n) : 0;
}
