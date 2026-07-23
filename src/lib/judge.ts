import { execFileSync } from "node:child_process";
import { setWorkUnitJudged, withStore } from "./store";
import { repoNameForRoot } from "./repo-tags";

/**
 * LLM-as-judge (pointwise scoring) for git deliveries — OFFLINE and
 * operator-triggered only; the token spend is explicit and itself lands in
 * the litellm usage log (self-accounting).
 *
 * Guardrails from arXiv 2508.05469 ("evaluation inversion" — judges prefer
 * fabricated content and fail catastrophically without context): the judge
 * ALWAYS receives full context (message + actual patch), and its scores are
 * calibration-gated — the CLI report shows agreement with the rework
 * verifier, and verdicts stay out of the dashboard until that agreement is
 * demonstrated.
 */

export interface JudgeVerdict {
  complexity: number; // 1-5
  quality: number; // 1-5
  rationale: string;
}

export interface JudgeCandidate {
  ref: string;
  project: string;
  points: number | null;
  rework_ref: string | null;
  title: string | null;
}

export type JudgeClient = (prompt: string) => Promise<string>;

const SYSTEM_PROMPT = `You judge a single git commit written by an AI coding agent.
Score it pointwise. Respond with STRICT JSON only, no prose:
{"complexity": <1-5>, "quality": <1-5>, "rationale": "<one short line>"}
complexity: 1=trivial mechanical change, 3=moderate feature/fix, 5=intricate cross-cutting change.
quality: 1=broken/sloppy, 3=acceptable, 5=clean, correct-looking, well-scoped.
Judge only from the provided message and diff.`;

export function defaultJudgeClient(model: string): JudgeClient {
  const url =
    process.env.BLACKBOX_JUDGE_URL ?? "http://localhost:4000/v1/chat/completions";
  const key = process.env.BLACKBOX_JUDGE_KEY;

  return async (prompt: string): Promise<string> => {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(key ? { authorization: `Bearer ${key}` } : {}),
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: prompt },
        ],
        temperature: 0,
      }),
    });
    if (!res.ok) throw new Error(`judge http ${res.status}`);
    const data = (await res.json()) as {
      choices?: { message?: { content?: string } }[];
    };
    return data.choices?.[0]?.message?.content ?? "";
  };
}

export function parseVerdict(raw: string): JudgeVerdict | null {
  const jsonMatch = raw.match(/\{[\s\S]*\}/);
  if (!jsonMatch) return null;
  try {
    const v = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
    const complexity = Number(v.complexity);
    const quality = Number(v.quality);
    if (
      !Number.isFinite(complexity) ||
      !Number.isFinite(quality) ||
      complexity < 1 ||
      complexity > 5 ||
      quality < 1 ||
      quality > 5
    ) {
      return null;
    }
    return {
      complexity,
      quality,
      rationale: typeof v.rationale === "string" ? v.rationale.slice(0, 300) : "",
    };
  } catch {
    return null;
  }
}

const PATCH_CAP = 8_000;

/** Full-context prompt: message + stat + capped patch (anti-inversion). */
export function commitPrompt(repoRoot: string, sha: string): string | null {
  try {
    const show = execFileSync(
      "git",
      ["-C", repoRoot, "show", "--stat", "--patch", "--format=%s%n%n%b", sha],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 16 * 1024 * 1024 },
    );
    return show.length > PATCH_CAP ? show.slice(0, PATCH_CAP) + "\n[...patch truncated]" : show;
  } catch {
    return null;
  }
}

export interface JudgeRunResult {
  judged: number;
  skipped: number;
  failed: number;
  calibration: {
    n: number;
    /** mean judged complexity per SP bucket — heuristic calibration. */
    complexityBySp: Record<string, { mean: number; n: number }>;
    /** mean judged quality: reworked vs clean units — verifier agreement. */
    qualityReworked: { mean: number; n: number };
    qualityClean: { mean: number; n: number };
  };
}

export interface JudgeOpts {
  window?: number | "all";
  limit?: number;
  force?: boolean;
  client: JudgeClient;
  /** repo name -> root path resolver (injectable for tests). */
  repoRootOf?: (project: string) => string | null;
  storePath?: string;
}

/** Judge unjudged units (newest first); store verdicts; report calibration. */
export async function runJudge(opts: JudgeOpts): Promise<JudgeRunResult> {
  const limit = opts.limit ?? 200;
  const window = opts.window ?? 30;
  const cutoff =
    window === "all" ? "" : new Date(Date.now() - window * 86_400_000).toISOString();

  const candidates = withStore((db) => {
    return db
      .prepare(
        `SELECT ref, project, points, rework_ref, title FROM work_units
         WHERE source = 'git' AND project IS NOT NULL
           ${opts.force ? "" : "AND judged_json IS NULL"}
           ${cutoff ? "AND delivered_at >= ?" : ""}
         ORDER BY delivered_at DESC LIMIT ?`,
      )
      .all(...(cutoff ? [cutoff, limit] : [limit])) as unknown as JudgeCandidate[];
  }, opts.storePath);

  let judged = 0;
  let skipped = 0;
  let failed = 0;

  for (const c of candidates) {
    const sha = c.ref.split("@")[1];
    const root = opts.repoRootOf ? opts.repoRootOf(c.project) : null;
    const prompt = root && sha ? commitPrompt(root, sha) : null;
    if (prompt === null) {
      skipped += 1;
      continue;
    }
    try {
      const raw = await opts.client(prompt);
      const verdict = parseVerdict(raw);
      if (verdict === null) {
        failed += 1;
        continue;
      }
      withStore((db) => setWorkUnitJudged(db, "git", c.ref, JSON.stringify(verdict)), opts.storePath);
      judged += 1;
    } catch {
      failed += 1;
    }
  }

  return { judged, skipped, failed, calibration: calibrate(opts.storePath) };
}

function spBucket(points: number | null): string {
  if (points == null) return "?";
  if (points <= 1) return "XS";
  if (points <= 2) return "S";
  if (points <= 5) return "M";
  if (points <= 13) return "L";
  if (points < 32) return "XL";
  return "XXL";
}

/** Calibration over ALL judged units (the gate before dashboard surfacing). */
export function calibrate(storePath?: string): JudgeRunResult["calibration"] {
  const rows = withStore((db) => {
    return db
      .prepare(
        `SELECT points, rework_ref, judged_json AS j FROM work_units
         WHERE source = 'git' AND judged_json IS NOT NULL`,
      )
      .all() as { points: number | null; rework_ref: string | null; j: string }[];
  }, storePath);

  const bySp = new Map<string, { sum: number; n: number }>();
  let reworkSum = 0;
  let reworkN = 0;
  let cleanSum = 0;
  let cleanN = 0;

  for (const r of rows) {
    let v: JudgeVerdict | null = null;
    try {
      v = JSON.parse(r.j) as JudgeVerdict;
    } catch {
      continue;
    }
    const bucket = spBucket(r.points);
    const agg = bySp.get(bucket) ?? { sum: 0, n: 0 };
    agg.sum += v.complexity;
    agg.n += 1;
    bySp.set(bucket, agg);

    if (r.rework_ref !== null) {
      reworkSum += v.quality;
      reworkN += 1;
    } else {
      cleanSum += v.quality;
      cleanN += 1;
    }
  }

  const complexityBySp: Record<string, { mean: number; n: number }> = {};
  for (const [bucket, agg] of bySp) {
    complexityBySp[bucket] = { mean: agg.sum / agg.n, n: agg.n };
  }

  return {
    n: rows.length,
    complexityBySp,
    qualityReworked: { mean: reworkN > 0 ? reworkSum / reworkN : 0, n: reworkN },
    qualityClean: { mean: cleanN > 0 ? cleanSum / cleanN : 0, n: cleanN },
  };
}

/**
 * Default project→repo-root resolver: the scanner's git cursor keys are repo
 * roots; map each through the same names logic the scanner used and match on
 * the display name.
 */
export function defaultRepoRootOf(storePath?: string): (project: string) => string | null {
  const roots = withStore((db) => {
    const rows = db
      .prepare(
        "SELECT cursor_key AS k FROM ingest_offsets WHERE source = 'git' AND cursor_key LIKE '/%'",
      )
      .all() as { k: string }[];
    return rows.map((r) => r.k);
  }, storePath);

  const byName = new Map<string, string>();
  for (const root of roots) {
    byName.set(repoNameForRoot(root).toLowerCase(), root);
  }
  return (project: string) => byName.get(project.toLowerCase()) ?? null;
}
