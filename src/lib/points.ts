/**
 * Deterministic, layered story-point resolver.
 *
 * Three layers, highest precedence first; returns `{points, method}` or null:
 *
 *  1. explicit  — markdown markers `**N SP**` / `**Points:** N` in a body
 *  2. label     — effort labels (low/xs→1, small/s→2, medium/m→3, high/l→5,
 *                 xhigh/xl→8)
 *  3. estimated — diff-size buckets over {files_changed, insertions+deletions};
 *                 the point value is the MAX of the two dimensions' buckets
 *                 (growing a diff never lowers the estimate — monotonic).
 *
 * Pure functions; no I/O. Adapters gather body/label/diff and call resolve().
 */

export type PointsMethod = "explicit" | "label" | "estimated";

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

const EFFORT_TO_SP: Record<string, number> = {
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
};

// {max (inclusive), points}; first matching threshold wins; else → 8.
const FILES_BUCKETS: [number, number][] = [
  [2, 1],
  [5, 2],
  [10, 3],
  [20, 5],
];
const LINES_BUCKETS: [number, number][] = [
  [50, 1],
  [200, 2],
  [600, 3],
  [2000, 5],
];
const MAX_BUCKET = 8;

export function resolve(input: PointsInput): PointsResult {
  return explicit(input.body) ?? label(input.label) ?? estimated(input.diff);
}

export function explicit(body: string | null | undefined): PointsResult {
  if (typeof body !== "string") return null;
  const sp = body.match(/\*\*(\d+(?:\.\d+)?)\s*SP\*\*/i);
  if (sp) return { points: parseFloat(sp[1]), method: "explicit" };
  const pts = body.match(/\*\*Points:\*\*\s*(\d+(?:\.\d+)?)/i);
  if (pts) return { points: parseFloat(pts[1]), method: "explicit" };
  return null;
}

export function label(effort: string | null | undefined): PointsResult {
  if (typeof effort !== "string") return null;
  const pts = EFFORT_TO_SP[effort.toLowerCase()];
  return pts === undefined ? null : { points: pts, method: "label" };
}

export function estimated(diff: DiffStats | null | undefined): PointsResult {
  if (!diff || typeof diff !== "object") return null;
  const files = nn(diff.files_changed);
  const lines = nn(diff.insertions) + nn(diff.deletions);
  if (files <= 0 && lines <= 0) return null; // no deliverable diff → overhead
  return {
    points: Math.max(bucket(files, FILES_BUCKETS), bucket(lines, LINES_BUCKETS)),
    method: "estimated",
  };
}

function bucket(value: number, thresholds: [number, number][]): number {
  for (const [max, pts] of thresholds) if (value <= max) return pts;
  return MAX_BUCKET;
}

function nn(n: number | undefined): number {
  return typeof n === "number" && n > 0 ? Math.trunc(n) : 0;
}
